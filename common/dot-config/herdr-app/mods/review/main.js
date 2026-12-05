import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, focused, agents, exec, hc, run, readTextFile, watchFolder, theme, settings, notify, props } from "herdr";

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}

const key = () => JSON.stringify(location());
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function parseDiff(rawDiff) {
  const files = [];
  if (!rawDiff) return files;
  const chunks = rawDiff.split(/^diff --git /m).filter(Boolean);
  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    const header = lines[0];
    const match = header.match(/a\/(.+?) b\/(.+)/);
    const path = match ? match[2] : header.trim();
    const hunks = [];
    let add = 0, del = 0, inHunk = false;
    let oldLine = 0, newLine = 0;

    for (const line of lines) {
      if (line.startsWith("@@")) {
        inHunk = true;
        const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
        if (hunkMatch) {
          oldLine = parseInt(hunkMatch[1], 10);
          newLine = parseInt(hunkMatch[2], 10);
        }
        hunks.push({ kind: "@", text: line, lineNum: null });
      } else if (inHunk) {
        if (line.startsWith("+")) {
          add++;
          hunks.push({ kind: "+", text: line.slice(1) || " ", lineNum: newLine++ });
        } else if (line.startsWith("-")) {
          del++;
          hunks.push({ kind: "-", text: line.slice(1) || " ", lineNum: oldLine++ });
        } else if (line.startsWith(" ")) {
          oldLine++;
          hunks.push({ kind: " ", text: line.slice(1) || " ", lineNum: newLine++ });
        }
      }
    }
    files.push({ path, add, del, hunks });
  }
  return files;
}

function defaultGrouping(files) {
  if (!files.length) return [];
  const groupsMap = new Map();

  for (const f of files) {
    const parts = f.path.split("/");
    let groupKey = "general";
    let type = "feature";

    if (parts[0] === "mods" && parts[1]) {
      groupKey = parts[1];
      type = "feature";
    } else if (parts[0] === "Core" && parts[1]) {
      groupKey = `Core/${parts[1]}`;
      type = "feature";
    } else if (f.path.includes("test") || f.path.includes("Test")) {
      groupKey = "Tests";
      type = "fix";
    } else if (f.path.includes("doc") || f.path.endsWith(".md")) {
      groupKey = "Documentation";
      type = "docs";
    } else if (parts.length > 1) {
      groupKey = parts[0];
      type = "refactor";
    }

    if (!groupsMap.has(groupKey)) {
      groupsMap.set(groupKey, {
        id: `g-${groupsMap.size + 1}`,
        type,
        title: `${groupKey} changes`,
        description: `Unstaged changes affecting ${groupKey}.`,
        files: [],
      });
    }
    groupsMap.get(groupKey).files.push(f.path);
  }
  return Array.from(groupsMap.values());
}

export default class CodeReview extends View {
  init(_props, cx) {
    this.root = null;
    this.on = null;
    this.context = null;
    this.loading = false;
    this.analyzing = false;
    this.error = null;
    this.files = [];
    this.groups = [];
    this.groupStates = {}; // id -> { approved: boolean, feedback: string, status: "pending" | "approved" | "feedback_sent" }
    this.inputs = {};      // id -> InputState
    this.expanded = {};    // id -> boolean
    this.lineComments = {}; // lineKey -> { comments: [{id, text, time}], openInput: boolean }
    this.lineInputs = {};   // lineKey -> InputState
    this.handle = cx.focus_handle();
    this.refresh(cx);
  }

  ensureInputs() {
    for (const g of this.groups) {
      if (!this.inputs[g.id]) {
        this.inputs[g.id] = InputState.new({ placeholder: "Tell agent what to change in this group…" });
      }
    }
  }

  toggleLineInput(lineKey, cx) {
    if (!this.lineInputs[lineKey]) {
      this.lineInputs[lineKey] = InputState.new({ placeholder: "Add inline feedback for agent on this line…" });
    }
    if (!this.lineComments[lineKey]) {
      this.lineComments[lineKey] = { comments: [], openInput: false };
    }
    this.lineComments[lineKey].openInput = !this.lineComments[lineKey].openInput;
    cx.notify();
  }

  removeLineComment(lineKey, commentId, cx) {
    if (this.lineComments[lineKey]) {
      this.lineComments[lineKey].comments = this.lineComments[lineKey].comments.filter((c) => c.id !== commentId);
      cx.notify();
    }
  }

  watch(root, cx) {
    if (this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch (_err) {
        this.watched = null;
      }
    });
  }

  getState(groupId) {
    if (!this.groupStates[groupId]) {
      this.groupStates[groupId] = { approved: false, feedback: "", status: "pending" };
    }
    return this.groupStates[groupId];
  }

  refresh(cx) {
    if (this.loading) return;
    const loc = location();
    const context = key();
    const cwd = loc.cwd, on = loc.on;
    if (context !== this.context) {
      this.context = context;
      this.root = null;
      this.files = [];
      this.groups = [];
      this.error = null;
      this.watched = null;
    }
    if (!cwd) return;
    this.loading = true;

    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (key() !== context) return;
        if (top.code !== 0) {
          this.root = null;
          this.files = [];
          this.groups = [];
          this.error = "Not a git repository";
          return;
        }

        const root = top.stdout.trim();
        this.root = root;
        this.on = on;
        this.watch(root, cx);

        // Fetch unstaged diffs
        const diffRes = await exec("git", [...READ, "diff", "--no-ext-diff", "--no-textconv", "--no-color"], { cwd: root, on });
        const parsedFiles = parseDiff(diffRes.stdout);

        // Check untracked files
        const statusRes = await exec("git", [...READ, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, on });
        if (statusRes.code === 0 && statusRes.stdout) {
          const entries = statusRes.stdout.split("\0").filter(Boolean);
          for (const entry of entries) {
            const xy = entry.slice(0, 2);
            const path = entry.slice(3);
            if (xy === "??" && !parsedFiles.some((f) => f.path === path)) {
              const content = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
              if (content !== null && !content.includes("\0")) {
                const lines = content.slice(0, 50000).split("\n");
                parsedFiles.push({
                  path,
                  add: lines.length,
                  del: 0,
                  hunks: [{ kind: "@", text: `@@ -0,0 +1,${lines.length} @@`, lineNum: null }, ...lines.map((l, i) => ({ kind: "+", text: l, lineNum: i + 1 }))],
                });
              }
            }
          }
        }

        this.files = parsedFiles;
        this.error = null;

        // Initialize default grouping if needed
        if (!this.groups.length && parsedFiles.length) {
          this.groups = defaultGrouping(parsedFiles);
          this.ensureInputs();
          if (this.groups.length && !Object.keys(this.expanded).length) {
            this.expanded[this.groups[0].id] = true;
          }
        }
      } catch (err) {
        if (key() === context) this.error = String(err);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  analyzeWithAgent(cx) {
    if (this.analyzing || !this.files.length || !this.root) return;
    this.analyzing = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const fileSummaries = this.files.map((f) => {
          const sample = f.hunks.slice(0, 25).map((h) => `${h.kind}${h.text}`).join("\n");
          return `--- ${f.path} (+${f.add}/-${f.del})\n${sample}`;
        }).join("\n\n").slice(0, 16000);

        const prompt = `You are a senior code reviewer. Group the following unstaged git changes by logical feature or bug fix (NOT strictly by file; group across files when they belong to the same logical intent).
For each group, provide:
- id: unique string ("g1", "g2", ...)
- type: "feature" | "fix" | "refactor" | "chore" | "docs"
- title: concise conventional-commit style title (e.g. "feat(combat): Refactor state determinizer")
- description: 1-2 sentence explanation of what this logical unit accomplishes
- files: array of relative file paths from the diff belonging to this group

Changes diff:
${fileSummaries}

Respond ONLY with valid JSON with no markdown wrapping and no conversational text:
{"groups":[{"id":"g1","type":"feature","title":"...","description":"...","files":["..."]}]}`;

        const parseGroups = (stdout) => {
          if (!stdout) return null;
          try {
            const raw = stdout.replace(/```json/gi, "").replace(/```/g, "").trim();
            const match = raw.match(/\{[\s\S]*\}/);
            if (match) {
              const parsed = JSON.parse(match[0]);
              if (Array.isArray(parsed.groups) && parsed.groups.length > 0) {
                return parsed.groups;
              }
            }
          } catch (_e) {
            return null;
          }
          return null;
        };

        let groups = null;
        try {
          const agyRes = await exec("agy", ["-p", prompt], { cwd: this.root, on: this.on });
          if (agyRes.code === 0 && agyRes.stdout) {
            groups = parseGroups(agyRes.stdout);
          }
        } catch (_agyErr) {
          // agy failed; fall back to omp
        }

        if (!groups) {
          try {
            const ompRes = await exec("omp", ["-p", "--no-tools", "--thinking", "off", prompt], { cwd: this.root, on: this.on });
            if (ompRes.code === 0 && ompRes.stdout) {
              groups = parseGroups(ompRes.stdout);
            }
          } catch (_ompErr) {
            // Retain current groups on failure
          }
        }

        if (groups && groups.length > 0) {
          this.groups = groups;
          this.ensureInputs();
        }
      } catch (_err) {
        // Retain current groups on failure
      } finally {
        this.analyzing = false;
        cx.notify();
      }
    });
  }

  approveGroup(groupId, cx) {
    const st = this.getState(groupId);
    st.approved = !st.approved;
    st.status = st.approved ? "approved" : "pending";
    cx.notify();

    // Optionally stage the approved files in git
    const group = this.groups.find((g) => g.id === groupId);
    if (st.approved && group?.files?.length && this.root) {
      cx.spawn(async (_cx) => {
        try {
          await exec("git", ["add", "--", ...group.files], { cwd: this.root, on: this.on });
          notify({ title: "Group Approved", body: `Staged ${group.files.length} file(s) for ${group.title}` });
        } catch (_err) {
          // Soft failure on staging
        }
      });
    }
  }

  sendFeedback(groupId, cx) {
    const input = this.inputs[groupId];
    const text = input ? input.value.trim() : "";
    if (!text) return;

    const group = this.groups.find((g) => g.id === groupId);
    const st = this.getState(groupId);
    st.feedback = text;
    st.status = "feedback_sent";
    st.approved = false;
    input.set_value("");
    cx.notify();

    cx.spawn(async (_cx) => {
      const space = spaces().find((s) => s.active);
      const spaceAgents = agents().filter((a) => a.space === space?.id);
      const activeAgent = spaceAgents.find((a) => a.status === "working") || spaceAgents[0];

      const feedbackPayload = `[Code Review Feedback on "${group?.title ?? groupId}"]
Affected files: ${group?.files?.join(", ") ?? "current changes"}
Feedback:
${text}

Please address this feedback and update the code accordingly.`;

      if (activeAgent?.terminal) {
        await hc(["send", activeAgent.terminal, feedbackPayload]);
        notify({ title: "Feedback Sent to Agent", body: `Delivered to terminal ${activeAgent.terminal}` });
      } else {
        run("tab.new", {
          name: `Fix: ${group?.title?.slice(0, 20) ?? groupId}`,
          argv: ["omp"],
          task: feedbackPayload,
        });
        notify({ title: "Agent Task Created", body: "Opened new agent tab to address feedback" });
      }
    });
  }

  sendLineFeedback(group, filePath, hunk, lineKey, cx) {
    const input = this.lineInputs[lineKey];
    const text = input ? input.value.trim() : "";
    if (!text) return;

    if (!this.lineComments[lineKey]) {
      this.lineComments[lineKey] = { comments: [], openInput: false };
    }
    const cd = this.lineComments[lineKey];
    cd.comments.push({ id: Date.now(), text, time: Date.now() });
    cd.openInput = false;
    input.set_value("");

    // Update group status to indicate feedback sent
    const st = this.getState(group.id);
    st.status = "feedback_sent";
    st.approved = false;
    cx.notify();

    cx.spawn(async (_cx) => {
      const space = spaces().find((s) => s.active);
      const spaceAgents = agents().filter((a) => a.space === space?.id);
      const activeAgent = spaceAgents.find((a) => a.status === "working") || spaceAgents[0];

      const lineDesc = hunk.lineNum ? `line ${hunk.lineNum}` : "hunk";
      const feedbackPayload = `[Inline Code Review on "${group.title}"]
File: ${filePath} (${lineDesc})
Diff line:
  ${hunk.kind} ${hunk.text}

Reviewer Comment:
${text}

Please address this specific inline review comment in ${filePath}.`;

      if (activeAgent?.terminal) {
        await hc(["send", activeAgent.terminal, feedbackPayload]);
        notify({ title: "Inline Comment Sent", body: `Sent to ${activeAgent.terminal} on ${filePath}:${hunk.lineNum ?? ""}` });
      } else {
        run("tab.new", {
          name: `Fix ${filePath.split("/").pop()}:${hunk.lineNum ?? ""}`,
          argv: ["omp"],
          task: feedbackPayload,
        });
        notify({ title: "Agent Task Created", body: `Started tab for ${filePath}:${hunk.lineNum ?? ""}` });
      }
    });
  }

  typeColor(type, t) {
    switch (type) {
      case "feature":
        return { bg: t.working + "22", text: t.working };
      case "fix":
        return { bg: t.blocked + "22", text: t.blocked };
      case "refactor":
        return { bg: t.accent + "22", text: t.accent };
      case "docs":
      case "chore":
      default:
        return { bg: t.raised, text: t.muted };
    }
  }

  renderDiffHunks(group, files, t) {
    const matchingFiles = this.files.filter((f) => files.includes(f.path));
    if (!matchingFiles.length) {
      return div().p(8).text_size(11).text_color(t.dim).child("No diff available for these files.");
    }

    return v_flex()
      .w_full()
      .gap(6)
      .p(6)
      .rounded(6)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .font_family(settings().font_family ?? "JetBrains Mono")
      .text_size(11)
      .children(
        matchingFiles.map((file) =>
          v_flex()
            .w_full()
            .gap(3)
            .child(
              h_flex()
                .h(22)
                .px(6)
                .gap(6)
                .items_center()
                .bg(t.raised)
                .rounded(4)
                .child(svg("mods/files/file.svg").size(12).text_color(t.muted))
                .child(div().font_medium().text_color(t.foreground).child(file.path))
                .child(div().flex_1())
                .child(div().text_color(t.ansi2).child(`+${file.add}`))
                .child(div().text_color(t.ansi1).child(`−${file.del}`))
            )
            .child(
              v_flex()
                .w_full()
                .gap(1)
                .children(
                  file.hunks.slice(0, 100).map((h, lineIdx) => {
                    const lineKey = `${group.id}:${file.path}:${lineIdx}`;
                    const commentData = this.lineComments[lineKey] || { comments: [], openInput: false };
                    const hasComments = Boolean(commentData.comments.length);

                    return v_flex()
                      .w_full()
                      .gap(2)
                      .child(
                        h_flex()
                          .min_h(20)
                          .w_full()
                          .px(6)
                          .gap(6)
                          .items_center()
                          .rounded(2)
                          .when(h.kind === "@", (el) => el.bg(t.raised).text_color(t.dim))
                          .when(h.kind === "+", (el) => el.bg(t.ansi2 + "16").text_color(t.ansi2))
                          .when(h.kind === "-", (el) => el.bg(t.ansi1 + "16").text_color(t.ansi1))
                          .when(h.kind === " ", (el) => el.text_color(t.muted))
                          .child(div().w(26).flex_none().text_right().text_size(9.5).text_color(t.dim).child(h.lineNum ? String(h.lineNum) : ""))
                          .child(div().w(8).flex_none().text_size(10).text_color(t.dim).child(h.kind === "@" ? "" : h.kind))
                          .child(div().flex_1().truncate().child(h.text))
                          .when(h.kind !== "@", (el) =>
                            el.child(
                              div()
                                .id(`btn-comment-${lineKey}`)
                                .w(hasComments ? 26 : 18)
                                .h(18)
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded(3)
                                .bg(hasComments ? t.accent + "26" : t.raised)
                                .border_1()
                                .border_color(hasComments ? t.accent : t.border)
                                .text_size(hasComments ? 9.5 : 11)
                                .text_color(hasComments ? t.accent : t.dim)
                                .hover((s) => s.bg(t.hover).text_color(t.foreground).border_color(t.accent))
                                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                                .on_click((_e, cx) => {
                                  cx.stop_propagation();
                                  this.toggleLineInput(lineKey, cx);
                                })
                                .child(hasComments ? `💬 ${commentData.comments.length}` : "+")
                            )
                          )
                      )
                      // Existing inline comments under this line
                      .when(hasComments, (el) =>
                        el.child(
                          v_flex()
                            .w_full()
                            .pl(38)
                            .pr(6)
                            .py(2)
                            .gap(3)
                            .children(
                              commentData.comments.map((c) =>
                                h_flex()
                                  .w_full()
                                  .p(5)
                                  .gap(6)
                                  .items_center()
                                  .rounded(4)
                                  .bg(t.surface)
                                  .border_1()
                                  .border_color(t.border)
                                  .child(svg("mods/workspace-chrome/square-pen.svg").size(12).text_color(t.accent).flex_none())
                                  .child(
                                    div()
                                      .flex_1()
                                      .text_size(11)
                                      .text_color(t.foreground)
                                      .child(c.text)
                                  )
                                  .child(
                                    div()
                                      .px(5)
                                      .py(1)
                                      .rounded(3)
                                      .bg(t.working + "22")
                                      .text_size(9.5)
                                      .font_medium()
                                      .text_color(t.working)
                                      .child("Sent to agent")
                                  )
                                  .child(
                                    div()
                                      .px(4)
                                      .py(1)
                                      .rounded(3)
                                      .text_size(10)
                                      .text_color(t.dim)
                                      .hover((s) => s.text_color(t.blocked))
                                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                                      .on_click((_e, cx) => {
                                        cx.stop_propagation();
                                        this.removeLineComment(lineKey, c.id, cx);
                                      })
                                      .child("✕")
                                  )
                              )
                            )
                        )
                      )
                      // Inline feedback input box
                      .when(commentData.openInput && Boolean(this.lineInputs[lineKey]), (el) =>
                        el.child(
                          v_flex()
                            .w_full()
                            .pl(38)
                            .pr(6)
                            .py(3)
                            .gap(4)
                            .rounded(5)
                            .bg(t.surface)
                            .border_1()
                            .border_color(t.accent)
                            .child(
                              h_flex()
                                .w_full()
                                .h(26)
                                .px(6)
                                .items_center()
                                .rounded(4)
                                .border_1()
                                .border_color(t.border)
                                .bg(t.background)
                                .child(
                                  Input.new(this.lineInputs[lineKey]).h_full().text_size(11).text_color(t.foreground)
                                )
                            )
                            .child(
                              h_flex()
                                .gap(6)
                                .justify_end()
                                .child(
                                  div()
                                    .px(6)
                                    .py(2)
                                    .rounded(3)
                                    .bg(t.raised)
                                    .text_size(10)
                                    .text_color(t.muted)
                                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                                    .on_click((_e, cx) => {
                                      cx.stop_propagation();
                                      commentData.openInput = false;
                                      cx.notify();
                                    })
                                    .child("Cancel")
                                )
                                .child(
                                  div()
                                    .px(8)
                                    .py(2)
                                    .rounded(3)
                                    .bg(t.solid)
                                    .text_size(10)
                                    .font_semibold()
                                    .text_color(t.solid_foreground)
                                    .hover((s) => s.bg(t.hover))
                                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                                    .on_click((_e, cx) => {
                                      cx.stop_propagation();
                                      this.sendLineFeedback(group, file.path, h, lineKey, cx);
                                    })
                                    .child("Send to Agent")
                                )
                            )
                        )
                      );
                  })
                )
            )
        )
      );
  }

  renderGroupCard(group, t) {
    const st = this.getState(group.id);
    const input = this.inputs[group.id];
    const isExpanded = Boolean(this.expanded[group.id]);
    const tc = this.typeColor(group.type, t);

    // Calculate diff line changes for files in this group
    const groupFiles = this.files.filter((f) => group.files?.includes(f.path));
    const add = groupFiles.reduce((sum, f) => sum + f.add, 0);
    const del = groupFiles.reduce((sum, f) => sum + f.del, 0);

    return v_flex()
      .id(`review-card-${group.id}`)
      .w_full()
      .p(10)
      .gap(8)
      .rounded(8)
      .border_1()
      .border_color(st.approved ? t.done : t.border)
      .bg(st.approved ? t.surface : t.background)
      // Header: Type badge, Title, Status badge
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(4)
              .bg(tc.bg)
              .text_size(10)
              .font_semibold()
              .text_color(tc.text)
              .child(group.type.toUpperCase())
          )
          .child(
            div()
              .flex_1()
              .truncate()
              .font_semibold()
              .text_size(12.5)
              .text_color(st.approved ? t.done : t.foreground)
              .child(group.title)
          )
          .when(st.approved, (el) =>
            el.child(
              h_flex()
                .gap(4)
                .px(6)
                .py(1)
                .rounded(4)
                .bg(t.done + "26")
                .items_center()
                .child(svg("mods/workspace-chrome/check.svg").size(11).text_color(t.done))
                .child(div().text_size(10.5).font_semibold().text_color(t.done).child("Approved"))
            )
          )
          .when(st.status === "feedback_sent", (el) =>
            el.child(
              div()
                .px(6)
                .py(1)
                .rounded(4)
                .bg(t.blocked + "26")
                .text_size(10.5)
                .font_semibold()
                .text_color(t.blocked)
                .child("Feedback Sent")
            )
          )
      )
      // Description
      .child(div().text_size(11.8).text_color(t.muted).child(group.description))
      // File paths & diff counters
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(`${group.files?.length ?? 0} file(s)`)
          )
          .when(add > 0, (el) => el.child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)))
          .when(del > 0, (el) => el.child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
          .child(div().flex_1())
          // Toggle Diff button
          .child(
            div()
              .id(`toggle-diff-${group.id}`)
              .px(6)
              .py(2)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .text_size(10.5)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.expanded[group.id] = !isExpanded;
                cx.notify();
              })
              .child(isExpanded ? "Hide Diff ▲" : "View Diff ▼")
          )
      )
      // Expandable Diff View with direct inline commenting
      .when(isExpanded, (el) => el.child(this.renderDiffHunks(group, group.files ?? [], t)))
      // Feedback history note if sent
      .when(Boolean(st.feedback), (el) =>
        el.child(
          h_flex()
            .px(8)
            .py(4)
            .rounded(4)
            .bg(t.raised)
            .gap(6)
            .items_center()
            .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("Feedback:"))
            .child(div().flex_1().truncate().text_size(11).text_color(t.muted).child(`"${st.feedback}"`))
        )
      )
      // Action Row: Group Feedback Input + Submit + Approve Button
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .border_t(1)
          .border_color(t.border)
          .pt(6)
          .child(
            h_flex()
              .w_full()
              .gap(6)
              .items_center()
              .when(Boolean(input), (el) =>
                el.child(
                  div()
                    .id(`fb-input-${group.id}`)
                    .flex_1()
                    .h(28)
                    .px(8)
                    .flex()
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.surface)
                    .cursor_text()
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .child(Input.new(input).h_full().text_size(11).text_color(t.foreground))
                )
              )
              .when(!input, (el) =>
                el.child(
                  div()
                    .id(`init-fb-${group.id}`)
                    .flex_1()
                    .h(28)
                    .px(8)
                    .flex()
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.surface)
                    .text_size(11)
                    .text_color(t.dim)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      this.inputs[group.id] = InputState.new({ placeholder: "Tell agent what to change in this group…" });
                      cx.notify();
                    })
                    .child("Click to add feedback for agent…")
                )
              )
              .child(
                div()
                  .id(`fb-send-${group.id}`)
                  .h(28)
                  .px(10)
                  .flex()
                  .items_center()
                  .rounded(5)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .text_color(t.foreground)
                  .text_size(11)
                  .font_medium()
                  .hover((s) => s.bg(t.hover).border_color(t.accent))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.sendFeedback(group.id, cx);
                  })
                  .child("Send Feedback")
              )
              .child(
                div()
                  .id(`approve-${group.id}`)
                  .h(28)
                  .px(10)
                  .flex()
                  .items_center()
                  .rounded(5)
                  .bg(st.approved ? t.raised : t.solid)
                  .border_1()
                  .border_color(st.approved ? t.border : t.solid)
                  .text_color(st.approved ? t.muted : t.solid_foreground)
                  .text_size(11)
                  .font_semibold()
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.approveGroup(group.id, cx);
                  })
                  .child(st.approved ? "Revoke" : "Approve")
              )
          )
      );
  }

  render(cx) {
    if (key() !== this.context) this.refresh(cx);
    const t = theme();
    const approvedCount = this.groups.filter((g) => this.getState(g.id).approved).length;
    const totalGroups = this.groups.length;
    const bare = props()?.bare === true;

    return v_flex()
      .id("review-panel")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      // Top Bar
      .child(
        h_flex()
          .h(bare ? 32 : 42)
          .flex_none()
          .px(14)
          .gap(8)
          .items_center()
          .when(bare, (el) => el.text_size(12.5))
          .when(!bare, (el) => el.border_b(1).border_color(t.border))
          .child((bare ? div().font_medium() : div().font_semibold()).child("Review"))
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .text_size(10.5)
              .text_color(t.muted)
              .child(`${totalGroups} group${totalGroups === 1 ? "" : "s"}`)
          )
          .when(totalGroups > 0, (el) =>
            el.child(
              div()
                .text_size(11)
                .text_color(approvedCount === totalGroups ? t.done : t.dim)
                .child(`${approvedCount}/${totalGroups} approved`)
            )
          )
          .child(div().flex_1())
          // Re-analyze with Agent button
          .child(
            h_flex()
              .id("btn-agent-group")
              .px(8)
              .py(3)
              .rounded(4)
              .gap(5)
              .items_center()
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .hover((s) => s.bg(t.hover).border_color(t.accent))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.analyzeWithAgent(cx);
              })
              .when(this.analyzing, (el) =>
                el.child(svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900))
              )
              .when(!this.analyzing, (el) =>
                el.child(svg("mods/workspace-chrome/git-compare.svg").size(12).text_color(t.accent))
              )
              .child(
                div()
                  .text_size(11)
                  .font_medium()
                  .text_color(this.analyzing ? t.working : t.foreground)
                  .child(this.analyzing ? "Grouping…" : "Group with Agent")
              )
          )
          // Refresh Button
          .child(
            div()
              .id("btn-review-refresh")
              .p(3)
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.refresh(cx);
              })
              .child(svg("mods/workspace-chrome/refresh.svg").size(13))
          )
      )
      // Body Area
      .child(
        v_flex()
          .id("review-body")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(8)
          .gap(8)
          .when(Boolean(this.error), (el) =>
            el.child(
              div().p(12).text_size(12).text_color(t.dim).child(this.error)
            )
          )
          .when(!this.error && !this.files.length && !this.loading, (el) =>
            el.child(
              v_flex()
                .p(24)
                .items_center()
                .gap(8)
                .child(svg("mods/workspace-chrome/circle-check.svg").size(24).text_color(t.done))
                .child(div().font_medium().text_color(t.foreground).child("No unstaged changes"))
                .child(div().text_size(11.5).text_color(t.dim).child("All changes in the active workspace are committed or staged."))
            )
          )
          .when(this.loading && !this.files.length, (el) =>
            el.child(
              h_flex()
                .p(16)
                .gap(8)
                .items_center()
                .justify_center()
                .child(svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.working).spin(900))
                .child(div().text_size(12).text_color(t.muted).child("Loading unstaged changes…"))
            )
          )
          .children(this.groups.map((grp) => this.renderGroupCard(grp, t)))
      );
  }
}
