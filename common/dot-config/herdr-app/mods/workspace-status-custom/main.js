import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, theme, run, window, keys, exec, shared, setShared, openOverlay } from "herdr";

function miniBar(t, fraction, status) {
  const pct = Math.min(100, Math.max(0, Math.round((fraction ?? 0) * 100)));
  let barColor = t.accent;
  if (status === "exhausted" || pct >= 90) {
    barColor = t.blocked;
  } else if (pct >= 70) {
    barColor = t.blocked + "cc";
  }

  return h_flex()
    .w(28)
    .h(4)
    .rounded(2)
    .bg(t.background)
    .border_1()
    .border_color(t.border)
    .child(
      div()
        .h_full()
        .w(`${pct}%`)
        .rounded(1)
        .bg(barColor)
    );
}

function parseAgyJsonGroups(groups) {
  const limits = [];
  for (const group of groups) {
    const groupName = group.name || "Gemini";
    const isGeminiGroup = groupName === "Gemini Models";
    const label = isGeminiGroup ? "Gemini" : groupName;
    for (const bucket of group.buckets || []) {
      const remainingFraction = bucket.remaining_fraction ?? 1;
      const validRemaining = Math.max(0, Math.min(100, Math.round(remainingFraction * 100)));
      const usedFraction = Math.max(0, Math.min(1, (100 - validRemaining) / 100));
      const resetsAt = bucket.reset_time ? Date.parse(bucket.reset_time) : null;
      const is5h = bucket.window === "5h" || bucket.name?.toLowerCase().includes("5");
      let windowLabel = bucket.window === "5h" ? "5h" : bucket.window === "weekly" ? "Weekly" : (bucket.window || "");
      if (!windowLabel) {
        windowLabel = is5h ? "5h" : "Weekly";
      }

      let id = bucket.id;
      if (!id) {
        if (isGeminiGroup) {
          id = is5h ? "gemini:5h" : "gemini:weekly";
        } else if (groupName.toLowerCase().includes("argon")) {
          id = "gemini-argon:weekly";
        } else {
          id = `${groupName}-${windowLabel}`.toLowerCase().replace(/\s+/g, "-");
        }
      }

      limits.push({
        id,
        group: groupName,
        label,
        limitName: bucket.name,
        window: {
          label: windowLabel,
          resetsAt: isNaN(resetsAt) ? null : resetsAt,
        },
        amount: {
          usedFraction,
          remainingFraction,
          remainingPct: validRemaining,
        },
        status: remainingFraction <= 0 ? "exhausted" : "ok",
      });
    }
  }
  return {
    provider: "google-antigravity",
    fetchedAt: Date.now(),
    limits,
  };
}

function parseAgyUsage(stdout) {
  if (!stdout || typeof stdout !== "string") return null;

  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const data = JSON.parse(trimmed);
      if (data.command?.data?.groups) {
        return parseAgyJsonGroups(data.command.data.groups);
      }
      if (data.groups) {
        return parseAgyJsonGroups(data.groups);
      }
    } catch (_) {}
  }

  const lines = trimmed.split("\n");
  const limits = [];

  for (const line of lines) {
    const lineTrimmed = line.trim();
    if (!lineTrimmed) continue;
    const parts = lineTrimmed.split("\t").map((p) => p.trim());
    if (parts.length < 3) continue;

    const group = parts[0];
    const limitName = parts[1];
    const remainingStr = parts[2];
    const resetIso = parts[3];

    const match = remainingStr.match(/([\d.]+)%/);
    const parsedPct = match ? parseFloat(match[1]) : parseFloat(remainingStr);
    const validRemaining = !isNaN(parsedPct) ? parsedPct : 100;
    const remainingFraction = validRemaining / 100;
    const usedFraction = Math.max(0, Math.min(1, (100 - validRemaining) / 100));

    let windowLabel = "";
    const lowerLimit = limitName.toLowerCase();
    const is5h = lowerLimit.includes("5") || lowerLimit.includes("five");
    const isWeekly = lowerLimit.includes("week");
    if (is5h) {
      windowLabel = "5h";
    } else if (isWeekly) {
      windowLabel = "Weekly";
    } else {
      windowLabel = limitName.replace(/limit|remaining/gi, "").trim();
    }

    let resetsAt = null;
    if (resetIso) {
      const parsedTime = Date.parse(resetIso);
      if (!isNaN(parsedTime)) {
        resetsAt = parsedTime;
      }
    }

    const isExhausted = validRemaining <= 0;
    const isGeminiGroup = group === "Gemini Models";
    const label = isGeminiGroup ? "Gemini" : group;

    let id = "";
    if (isGeminiGroup) {
      id = is5h ? "gemini:5h" : "gemini:weekly";
    } else if (group.toLowerCase().includes("argon")) {
      id = "gemini-argon:weekly";
    } else {
      id = `${group}-${windowLabel}`.toLowerCase().replace(/\s+/g, "-");
    }

    limits.push({
      id,
      group,
      label,
      limitName,
      window: {
        label: windowLabel,
        resetsAt,
      },
      amount: {
        usedFraction,
        remainingFraction,
        remainingPct: validRemaining,
      },
      status: isExhausted ? "exhausted" : "ok",
    });
  }

  return {
    provider: "google-antigravity",
    fetchedAt: Date.now(),
    limits,
  };
}

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    this.loading = false;
    this.usage = shared("omp_usage") || null;
    this.geminiUsage = shared("gemini_usage") || null;
    this.fetchUsage(cx);
    cx.timer.every(30000, (cx) => this.fetchUsage(cx));
  }

  fetchUsage(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [ompRes, agyRes] = await Promise.allSettled([
          exec("omp", ["usage", "--json"]),
          exec("agy", ["--print", "/usage"]),
        ]);

        let geminiReport = null;
        if (agyRes.status === "fulfilled" && agyRes.value.code === 0 && agyRes.value.stdout) {
          geminiReport = parseAgyUsage(agyRes.value.stdout);
          if (geminiReport) {
            this.geminiUsage = geminiReport;
            setShared("gemini_usage", geminiReport);
          }
        }

        if (ompRes.status === "fulfilled" && ompRes.value.code === 0 && ompRes.value.stdout) {
          const parsed = JSON.parse(ompRes.value.stdout);
          const existingReports = (parsed.reports || []).filter(
            (r) => r.provider !== "google-antigravity" && !r.provider?.includes("gemini")
          );
          const activeGemini = geminiReport || this.geminiUsage || shared("gemini_usage");
          if (activeGemini) {
            existingReports.unshift(activeGemini);
          }
          parsed.reports = existingReports;
          this.usage = parsed;
          setShared("omp_usage", parsed);
        }
      } catch (_err) {
        // Retain cached version on error
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  hint() {
    const mac = window()?.platform === "macos";
    const mod = {
      cmd: mac ? "⌘" : "Ctrl+",
      ctrl: mac ? "⌃" : "Ctrl+",
      shift: mac ? "⇧" : "Shift+",
      alt: mac ? "⌥" : "Alt+",
      option: mac ? "⌥" : "Alt+",
    };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  render() {
    const t = theme();
    const space = spaces().find((s) => s.active);
    const list = agents();
    const needs = list.filter((a) => a.status === "blocked").length;
    const working = list.some((a) => a.status === "working");
    const statusDotColor = needs > 0 ? t.blocked : working ? t.working : t.dim;

    const label = (icon, text) =>
      h_flex()
        .gap(6)
        .items_center()
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13).text_color(t.dim))
        .child(div().text_color(t.muted).child(text));

    // Parse usage data from instance or shared state
    const usageData = this.usage || shared("omp_usage");
    const reports = usageData?.reports || [];

    const geminiReport =
      this.geminiUsage ||
      shared("gemini_usage") ||
      reports.find(
        (r) => r.provider === "google-antigravity" || r.provider?.includes("gemini")
      );
    const deepseekReport = reports.find((r) => r.provider === "deepseek");

    // Extract Gemini limits
    const gemini5h = geminiReport?.limits?.find(
      (l) => l.id?.includes("5h") && l.label?.toLowerCase().includes("gemini")
    );
    const geminiWeekly = geminiReport?.limits?.find(
      (l) => l.id?.includes("weekly") && (l.label?.toLowerCase() === "gemini" || l.label?.toLowerCase().includes("gemini"))
    );

    const gemini5hPct = gemini5h != null ? Math.round((gemini5h.amount?.usedFraction ?? 0) * 100) : null;
    const geminiWeeklyPct = geminiWeekly != null ? Math.round((geminiWeekly.amount?.usedFraction ?? 0) * 100) : null;

    // Extract DeepSeek balance
    const balanceLimit =
      deepseekReport?.limits?.find(
        (l) => l.id?.includes("balance") || l.label === "Balance"
      ) || deepseekReport?.limits?.[0];
    const deepseekBalance =
      balanceLimit?.amount?.remaining != null
        ? `$${Number(balanceLimit.amount.remaining).toFixed(2)}`
        : null;

    return h_flex()
      .size_full()
      .px(14)
      .gap(16)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.8)
      .text_color(t.muted)
      .child(
        label(
          space?.machine ? "server" : "monitor",
          space?.machine ?? "This computer"
        )
      )
      .when(Boolean(space?.branch), (el) =>
        el.child(label("branch", space.branch))
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().size(6).rounded(3).bg(statusDotColor))
          .child(div().text_color(t.muted).child(`${list.length} agents`))
          .when(needs > 0, (el) =>
            el.child(
              div()
                .px(5)
                .py(0.5)
                .rounded(4)
                .bg(t.blocked + "26")
                .font_medium()
                .text_size(10.5)
                .text_color(t.blocked)
                .child(`${needs} needs you`)
            )
          )
      )
      .child(div().flex_1())
      // Quota & Balance Usage Pill
      .child(
        h_flex()
          .id("usage-tracker-trigger")
          .h(22)
          .gap(8)
          .items_center()
          .px(8)
          .rounded(4)
          .border_1()
          .border_color(t.border)
          .bg(t.surface)
          .hover((s) => s.bg(t.hover).border_color(t.input))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            openOverlay({
              mod: "usage-viewer",
              kind: "window",
              key: "usage-viewer",
              width: 480,
              height: 600,
            });
          })
          .when(this.loading, (el) =>
            el.child(svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.dim).spin(900))
          )
          // Gemini Quotas
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .child(svg("mods/workspace-status-custom/gemini.svg").size(12).text_color(t.accent))
              .child(div().font_medium().text_size(11.5).text_color(t.foreground).child("Gemini"))
              .when(gemini5h != null, (el) =>
                el.child(
                  h_flex()
                    .gap(4)
                    .items_center()
                    .child(div().text_size(10.5).text_color(t.muted).child("5h"))
                    .child(miniBar(t, gemini5h.amount?.usedFraction, gemini5h.status))
                    .child(
                      div()
                        .text_size(10.5)
                        .font_medium()
                        .text_color(gemini5hPct >= 90 ? t.blocked : t.dim)
                        .child(`${gemini5hPct}%`)
                    )
                )
              )
              .when(geminiWeekly != null, (el) =>
                el.child(
                  h_flex()
                    .gap(4)
                    .items_center()
                    .child(div().text_size(10.5).text_color(t.muted).child("7d"))
                    .child(miniBar(t, geminiWeekly.amount?.usedFraction, geminiWeekly.status))
                    .child(
                      div()
                        .text_size(10.5)
                        .font_medium()
                        .text_color(geminiWeeklyPct >= 90 ? t.blocked : t.dim)
                        .child(`${geminiWeeklyPct}%`)
                    )
                )
              )
              .when(gemini5h == null && geminiWeekly == null, (el) =>
                el.child(div().text_size(10.5).text_color(t.dim).child("…"))
              )
          )
          // Vertical 1px Divider
          .child(div().w(1).h(12).bg(t.border))
          // DeepSeek Balance
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .child(svg("mods/workspace-status-custom/deepseek.svg").size(12).text_color(t.accent))
              .child(div().font_medium().text_size(11.5).text_color(t.foreground).child("DeepSeek"))
              .child(
                div()
                  .text_size(10.5)
                  .font_medium()
                  .text_color(deepseekBalance !== null ? t.muted : t.dim)
                  .child(deepseekBalance !== null ? deepseekBalance : "…")
              )
          )
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).text_color(t.dim))
      )
      .child(
        div()
          .id("palette")
          .text_color(t.dim)
          .hover((s) => s.text_color(t.foreground))
          .on_click(() => run("app.palette"))
          .child(this.hint())
      );
  }
}
