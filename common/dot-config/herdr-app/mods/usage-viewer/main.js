import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, props, closeOverlay, shared, setShared } from "herdr";

function formatReset(resetsAt) {
  if (!resetsAt) return "";
  const diff = resetsAt - Date.now();
  if (diff <= 0) return "resets now";
  const mins = Math.floor(diff / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) {
    const remHours = hours % 24;
    return `resets in ${days}d ${remHours}h`;
  }
  if (hours > 0) {
    const remMins = mins % 60;
    return `resets in ${hours}h ${remMins}m`;
  }
  return `resets in ${mins}m`;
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

export default class UsageViewer extends View {
  init(_props, cx) {
    this.loading = false;
    this.error = null;
    this.handle = cx.focus_handle();

    const omp = shared("omp_usage");
    const gemini =
      shared("gemini_usage") ||
      omp?.reports?.find(
        (r) => r.provider === "google-antigravity" || r.provider?.includes("gemini")
      );

    // Fetch if shared state is missing either omp or gemini usage data
    if (!omp || !gemini) {
      this.refresh(cx);
    }
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();

    cx.spawn(async (cx) => {
      let ompData = null;
      let geminiReport = null;
      const errors = [];

      try {
        const [ompRes, agyRes] = await Promise.allSettled([
          exec("omp", ["usage", "--json"]),
          exec("agy", ["--print", "/usage"]),
        ]);

        if (ompRes.status === "fulfilled" && ompRes.value.code === 0 && ompRes.value.stdout) {
          try {
            ompData = JSON.parse(ompRes.value.stdout);
          } catch (e) {
            errors.push(`Failed to parse omp output: ${e.message}`);
          }
        } else if (ompRes.status === "fulfilled") {
          errors.push(`omp: ${ompRes.value.stderr || `Exit ${ompRes.value.code}`}`);
        } else {
          errors.push(`omp: ${ompRes.reason?.message || ompRes.reason}`);
        }

        if (agyRes.status === "fulfilled" && agyRes.value.code === 0 && agyRes.value.stdout) {
          try {
            geminiReport = parseAgyUsage(agyRes.value.stdout);
          } catch (e) {
            errors.push(`Failed to parse agy output: ${e.message}`);
          }
        } else if (agyRes.status === "fulfilled") {
          errors.push(`agy: ${agyRes.value.stderr || `Exit ${agyRes.value.code}`}`);
        } else {
          errors.push(`agy: ${agyRes.reason?.message || agyRes.reason}`);
        }

        if (geminiReport) {
          setShared("gemini_usage", geminiReport);
        }

        if (ompData) {
          const existingReports = (ompData.reports || []).filter(
            (r) => r.provider !== "google-antigravity" && !r.provider?.includes("gemini")
          );
          if (geminiReport) {
            existingReports.unshift(geminiReport);
          }
          ompData.reports = existingReports;
          setShared("omp_usage", ompData);
        } else if (geminiReport) {
          const existingOmp = shared("omp_usage") || { generatedAt: Date.now(), reports: [] };
          const existingReports = (existingOmp.reports || []).filter(
            (r) => r.provider !== "google-antigravity" && !r.provider?.includes("gemini")
          );
          existingReports.unshift(geminiReport);
          existingOmp.reports = existingReports;
          setShared("omp_usage", existingOmp);
        }

        this.error = errors.length > 0 && !ompData && !geminiReport ? errors.join("; ") : null;
      } catch (err) {
        this.error = String(err?.message || err);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  renderProgressBar(t, usedFraction, status) {
    const pct = Math.min(100, Math.max(0, Math.round(usedFraction * 100)));
    let barColor = t.accent;
    if (status === "exhausted" || pct >= 95) {
      barColor = t.blocked;
    } else if (pct >= 70) {
      barColor = t.warning || t.dim;
    }

    return h_flex()
      .w_full()
      .h(6)
      .rounded(3)
      .bg(t.raised)
      .child(
        div()
          .h_full()
          .w(`${pct}%`)
          .rounded(3)
          .bg(barColor)
      );
  }

  renderGeminiSection(t, geminiReport) {
    if (!geminiReport) {
      return div().text_color(t.muted).child("No Gemini usage data found");
    }

    const email = geminiReport.metadata?.email;
    const limits = geminiReport.limits || [];

    // Filter relevant limits
    const geminiLimits = limits
      .filter((l) => l.label?.toLowerCase().includes("gemini"))
      .sort((a, b) => {
        if (a.label !== b.label) {
          if (a.label === "Gemini") return -1;
          if (b.label === "Gemini") return 1;
        }
        const a5 = a.window?.label?.includes("5");
        const b5 = b.window?.label?.includes("5");
        if (a5 && !b5) return -1;
        if (!a5 && b5) return 1;
        return 0;
      });

    // Dedup shared limits
    const sharedLimitsMap = new Map();
    for (const l of limits) {
      if (!l.label?.toLowerCase().includes("gemini")) {
        const key = `${l.label}-${l.window?.label ?? ""}`;
        if (!sharedLimitsMap.has(key)) {
          sharedLimitsMap.set(key, l);
        }
      }
    }
    const sharedLimits = Array.from(sharedLimitsMap.values()).sort((a, b) => {
      const a5 = a.window?.label?.includes("5");
      const b5 = b.window?.label?.includes("5");
      if (a5 && !b5) return -1;
      if (!a5 && b5) return 1;
      return 0;
    });

    return v_flex()
      .w_full()
      .p(12)
      .gap(10)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(svg("mods/usage-viewer/gemini.svg").size(18).text_color(t.accent))
              .child(div().font_semibold().text_size(13).text_color(t.foreground).child("Google Gemini"))
          )
          .when(Boolean(email), (el) =>
            el.child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .child(email)
            )
          )
      )
      .children(
        geminiLimits.map((l) => {
          const usedPct = (l.amount?.usedFraction ?? 0) * 100;
          const resetStr = formatReset(l.window?.resetsAt);
          const isExhausted = l.status === "exhausted";

          return v_flex()
            .gap(4)
            .w_full()
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(
                      div()
                        .text_size(12)
                        .font_medium()
                        .text_color(t.foreground)
                        .child(l.label + (l.window?.label ? ` (${l.window.label})` : ""))
                    )
                    .when(isExhausted, (badge) =>
                      badge.child(
                        div()
                          .px(4)
                          .py(1)
                          .rounded(3)
                          .bg(t.blocked)
                          .text_size(9)
                          .font_semibold()
                          .text_color(t.chrome || t.canvas)
                          .child("EXHAUSTED")
                      )
                    )
                )
                .child(
                  div()
                    .text_size(11.5)
                    .text_color(isExhausted ? t.blocked : t.muted)
                    .child(`${usedPct.toFixed(1)}% used`)
                )
            )
            .child(this.renderProgressBar(t, l.amount?.usedFraction ?? 0, l.status))
            .when(Boolean(resetStr), (el) =>
              el.child(
                h_flex()
                  .justify_end()
                  .child(
                    div()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(resetStr)
                  )
              )
            );
        })
      )
      .when(sharedLimits.length > 0, (sec) =>
        sec.child(
          v_flex()
            .gap(5)
            .pt(6)
            .border_t(1)
            .border_color(t.border)
            .child(div().text_size(11).font_medium().text_color(t.dim).child("Shared Quotas"))
            .children(
              sharedLimits.map((l) => {
                const usedPct = (l.amount?.usedFraction ?? 0) * 100;
                const resetStr = formatReset(l.window?.resetsAt);
                return h_flex()
                  .items_center()
                  .justify_between()
                  .text_size(11)
                  .child(
                    div()
                      .text_color(t.muted)
                      .child(l.label + (l.window?.label ? ` (${l.window.label})` : ""))
                  )
                  .child(
                    h_flex()
                      .gap(6)
                      .child(div().text_color(t.foreground).child(`${usedPct.toFixed(1)}%`))
                      .when(Boolean(resetStr), (el) =>
                        el.child(div().text_color(t.dim).child(`· ${resetStr}`))
                      )
                  );
              })
            )
        )
      );
  }

  renderDeepseekSection(t, deepseekReport) {
    if (!deepseekReport) {
      return div().text_color(t.muted).child("No DeepSeek data found");
    }

    const limits = deepseekReport.limits || [];
    const balanceLimit =
      limits.find((l) => l.label === "Balance" || l.id?.includes("balance")) || limits[0];

    const amount = balanceLimit?.amount?.remaining ?? 0;
    const unit = balanceLimit?.amount?.unit?.toUpperCase() ?? "USD";
    const notes = balanceLimit?.notes || [];

    const isAvailable = deepseekReport.metadata?.isAvailable !== false;

    return v_flex()
      .w_full()
      .p(12)
      .gap(10)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(svg("mods/usage-viewer/deepseek.svg").size(18).text_color(t.accent))
              .child(div().font_semibold().text_size(13).text_color(t.foreground).child("DeepSeek Credits"))
          )
          .child(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .bg(isAvailable ? t.raised : t.blocked)
              .text_size(10.5)
              .text_color(isAvailable ? t.muted : t.chrome)
              .child(isAvailable ? "Active" : "Unavailable")
          )
      )
      .child(
        h_flex()
          .items_baseline()
          .gap(6)
          .child(
            div()
              .text_size(24)
              .font_bold()
              .text_color(t.foreground)
              .child(`$${Number(amount).toFixed(2)}`)
          )
          .child(
            div()
              .text_size(12)
              .text_color(t.dim)
              .child(unit)
          )
      )
      .when(notes.length > 0, (sec) =>
        sec.child(
          v_flex()
            .gap(4)
            .pt(4)
            .border_t(1)
            .border_color(t.border)
            .children(
              notes.map((note) =>
                div()
                  .text_size(11)
                  .text_color(t.muted)
                  .child(note)
              )
            )
        )
      );
  }

  render(cx) {
    const t = theme();
    const usageData = shared("omp_usage") || this.data;
    const reports = usageData?.reports || [];
    const geminiReport =
      shared("gemini_usage") ||
      reports.find(
        (r) => r.provider === "google-antigravity" || r.provider?.includes("gemini")
      );
    const deepseekReport = reports.find((r) => r.provider === "deepseek");

    const timestamp = geminiReport?.fetchedAt || usageData?.generatedAt;
    const updatedTime = timestamp
      ? new Date(timestamp).toLocaleTimeString()
      : (this.lastFetched?.toLocaleTimeString() ?? "");

    return v_flex()
      .id("usage-viewer-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(props().overlay);
          cx.stop_propagation();
        }
      })
      .size_full()
      .p(16)
      .gap(12)
      .bg(t.popover)
      .text_size(12)
      // Header / Title bar
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                div()
                  .text_size(15)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child("AI Usage & Quota Tracker")
              )
              .when(this.loading, (el) =>
                el.child(
                  div()
                    .text_size(11)
                    .text_color(t.accent)
                    .child("updating…")
                )
              )
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .id("btn-refresh")
                  .px(8)
                  .py(3)
                  .rounded(5)
                  .bg(t.raised)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => this.refresh(cx))
                  .child(div().text_size(11.5).text_color(t.foreground).child("↻ Refresh"))
              )
              .child(
                div()
                  .id("btn-close")
                  .px(8)
                  .py(3)
                  .rounded(5)
                  .bg(t.raised)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => closeOverlay(props().overlay))
                  .child(div().text_size(11.5).text_color(t.foreground).child("✕"))
              )
          )
      )
      // Error message if any
      .when(Boolean(this.error), (el) =>
        el.child(
          h_flex()
            .p(8)
            .rounded(6)
            .bg(t.blocked)
            .child(
              div()
                .text_size(11)
                .text_color(t.chrome || t.canvas)
                .child(`Error: ${this.error}`)
            )
        )
      )
      // Content area
      .child(
        v_flex()
          .gap(12)
          .overflow_y_scrollbar()
          .child(this.renderGeminiSection(t, geminiReport))
          .child(this.renderDeepseekSection(t, deepseekReport))
      )
      // Footer
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .pt(6)
          .border_t(1)
          .border_color(t.border)
          .child(
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child("Source: agy / omp usage")
          )
          .when(Boolean(updatedTime), (el) =>
            el.child(
              div()
                .text_size(10.5)
                .text_color(t.dim)
                .child(`Updated ${updatedTime}`)
            )
          )
      );
  }
}
