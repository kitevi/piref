import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const SELECTION_FILE = path.join(os.homedir(), ".pi", "ide-selection.json");
const TEMP_FILE = `${SELECTION_FILE}.${process.pid}.tmp`;
// Pi ignores references older than an hour; keep an idle one well inside that.
const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
// Panels that VS Code exposes as text editors but that nobody wants to reference.
const IGNORED_SCHEMES = new Set(["output"]);
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let lastWritten: { content: string; data: SelectionPayload } | undefined;

function ownsSelectionFile(): boolean {
  try {
    return lastWritten !== undefined && fs.readFileSync(SELECTION_FILE, "utf8") === lastWritten.content;
  } catch {
    return false;
  }
}

function selectionFileExists(): boolean {
  try {
    fs.readFileSync(SELECTION_FILE, "utf8");
    return true;
  } catch {
    return false;
  }
}

// Every window runs its own companion. The focused window takes over the
// reference; a background window only updates a reference it already owns, so
// reloads or edits in a window you are not looking at cannot steal it.
function mayWrite(): boolean {
  return vscode.window.state.focused || ownsSelectionFile() || !selectionFileExists();
}

function clearSelection() {
  try {
    // A different VS Code window may have written a newer selection.
    if (ownsSelectionFile()) fs.unlinkSync(SELECTION_FILE);
  } catch {
    // A missing selection file is already clear.
  }
  lastWritten = undefined;
}

interface LineRange {
  startLine: number;
  endLine: number;
}

/** Where a git document's content comes from: a revision, or a stage of the index (0 = staged, 1-3 = merge). */
type GitSource = { revision: string } | { stage: number };

interface Location {
  file: string;
  git?: GitSource;
  /** A VS Code local history snapshot of `file`, which the selected lines come from. */
  snapshot?: string;
  cell?: number;
}

interface FileSelection extends Location {
  ide: "vscode";
  timestamp: number;
  ranges?: LineRange[];
  /** Set when the lines are selected in one side of a diff: the version shown on the other side. */
  diffAgainst?: Location;
}

type SelectionPayload = FileSelection | {
  ide: "vscode";
  timestamp: number;
  unsupported: true;
  scheme: string;
};

function persistSelection(data: SelectionPayload) {
  try {
    fs.mkdirSync(path.dirname(SELECTION_FILE), { recursive: true, mode: 0o700 });
    const content = JSON.stringify(data);
    fs.writeFileSync(TEMP_FILE, content, { mode: 0o600 });
    fs.renameSync(TEMP_FILE, SELECTION_FILE);
    lastWritten = { content, data };
  } catch (error) {
    try { fs.unlinkSync(TEMP_FILE); } catch { /* Nothing to clean up. */ }
    console.error("piref: Failed to write VS Code selection:", error);
  }
}

/** Map a ref from VS Code's git extension to what `git show <ref>:<path>` would read. */
function gitSource(ref: string): GitSource {
  // "~" is the index if the file is staged, otherwise HEAD: the index content either way.
  if (ref === "" || ref === "~") return { stage: 0 };
  const stage = /^[~:]([0-3])$/.exec(ref);
  return stage ? { stage: Number(stage[1]) } : { revision: ref };
}

/** The JSON object that VS Code's git, Compare with Saved, and local history documents keep in their query. */
function jsonQuery(uri: vscode.Uri): Record<string, unknown> | undefined {
  try {
    const query: unknown = JSON.parse(uri.query);
    return query && typeof query === "object" ? query as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** VS Code's git extension: git:/path?{"path":"/abs/path","ref":"HEAD"} */
function locateGitDocument(uri: vscode.Uri): Location | undefined {
  const query = jsonQuery(uri);
  if (!query) return undefined;
  const { path: file, ref, submoduleOf } = query;
  // Submodule entries show a generated diff, not a file.
  if (submoduleOf !== undefined || typeof file !== "string" || !path.isAbsolute(file) || typeof ref !== "string") {
    return undefined;
  }
  return { file, git: gitSource(ref) };
}

/** Speedy Git: git-show://<revision>/<label>?<repo-relative path>#repo=<encoded repo path> */
function locateSpeedyGitDocument(uri: vscode.Uri): Location | undefined {
  const revision = uri.authority;
  const filePath = uri.query;
  let repo: string | undefined;
  for (const part of uri.fragment.split("&")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator) === "repo") {
      try {
        repo = decodeURIComponent(part.slice(separator + 1));
      } catch {
        repo = part.slice(separator + 1);
      }
    }
  }
  // "worktree" documents are submodule summaries, not files.
  if (!revision || revision === "worktree" || !filePath || path.isAbsolute(filePath) || !repo || !path.isAbsolute(repo)) {
    return undefined;
  }
  return {
    file: path.join(repo, filePath),
    git: revision === "staged" ? { stage: 0 } : { revision },
  };
}

function locateNotebookCell(document: vscode.TextDocument): Location | undefined {
  for (const notebook of vscode.workspace.notebookDocuments) {
    const cell = notebook.getCells().find(candidate => candidate.document === document);
    if (cell) return notebook.uri.scheme === "file" ? { file: notebook.uri.fsPath, cell: cell.index + 1 } : undefined;
  }
  return undefined;
}

/** Compare with Saved shows the file as saved on disk: showModifications:/abs/path?{"scheme":"file","query":""} */
function locateSavedFile(uri: vscode.Uri): Location | undefined {
  return jsonQuery(uri)?.scheme === "file" ? { file: uri.with({ scheme: "file" }).fsPath } : undefined;
}

/** The local path of a file: URI that VS Code serialized into a query. */
function localPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const uri = vscode.Uri.parse(value, true);
    return uri.scheme === "file" ? uri.fsPath : undefined;
  } catch {
    return undefined;
  }
}

/** Timeline's local history: vscode-local-history:/abs/path?{"location":"file:///…/User/History/…","associatedResource":"file:///abs/path"} */
function locateLocalHistory(uri: vscode.Uri): Location | undefined {
  const query = jsonQuery(uri);
  const file = localPath(query?.associatedResource);
  // A full copy of the file in VS Code's user data, which the agent can read directly.
  const snapshot = localPath(query?.location);
  return file && snapshot ? { file, snapshot } : undefined;
}

function locateUri(uri: vscode.Uri): Location | undefined {
  switch (uri.scheme) {
    case "file": return { file: uri.fsPath };
    case "git": return locateGitDocument(uri);
    case "git-show": return locateSpeedyGitDocument(uri);
    case "showModifications": return locateSavedFile(uri);
    case "vscode-local-history": return locateLocalHistory(uri);
    default: return undefined;
  }
}

function locate(document: vscode.TextDocument): Location | undefined {
  return document.uri.scheme === "vscode-notebook-cell" ? locateNotebookCell(document) : locateUri(document.uri);
}

function sameLocation(a: Location, b: Location): boolean {
  return a.file === b.file && a.snapshot === b.snapshot && a.cell === b.cell
    && JSON.stringify(a.git) === JSON.stringify(b.git);
}

/** The file pairs in the active tab: one for a diff editor, several for a multi-file diff. */
function activeDiffs(): vscode.TabInputTextDiff[] {
  const input: unknown = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputTextDiff) return [input];
  // Multi-file diffs (Open All Changes, commit and stash views) list their pairs in textDiffs.
  // VS Code still types that input as a proposed API, so check its shape instead.
  const textDiffs = (input as { textDiffs?: unknown } | undefined)?.textDiffs;
  return Array.isArray(textDiffs)
    ? textDiffs.filter((diff): diff is vscode.TabInputTextDiff => diff instanceof vscode.TabInputTextDiff)
    : [];
}

/** The other side of the diff that shows this document, if the active tab is one. */
function diffCounterpart(uri: vscode.Uri): vscode.Uri | undefined {
  const shown = uri.toString();
  for (const { original, modified } of activeDiffs()) {
    if (original?.toString() === shown) return modified;
    if (modified?.toString() === shown) return original;
  }
  return undefined;
}

/** Inclusive 1-based line ranges of the non-empty selections, sorted, with overlapping or adjacent ranges merged. */
function lineRanges(selections: readonly vscode.Selection[]): LineRange[] {
  const ranges = selections
    .filter(selection => !selection.isEmpty)
    .map(({ start, end }) => ({
      startLine: start.line + 1,
      // VS Code's end position is exclusive: column zero belongs to the previous line.
      endLine: end.line > start.line && end.character === 0 ? end.line : end.line + 1,
    }))
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: LineRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.startLine <= last.endLine + 1) last.endLine = Math.max(last.endLine, range.endLine);
    else merged.push({ ...range });
  }
  return merged;
}

function hasOpenTabs(): boolean {
  return vscode.window.tabGroups.all.some(group => group.tabs.length > 0);
}

function writeSelection() {
  if (!mayWrite()) return;
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    const notebook = vscode.window.activeNotebookEditor?.notebook;
    if (notebook?.uri.scheme === "file") {
      persistSelection({ file: notebook.uri.fsPath, ide: "vscode", timestamp: Date.now() });
    } else if (!hasOpenTabs()) {
      clearSelection();
    }
    // Otherwise a non-text tab (Settings, an image, a preview) is active: keep the last reference.
    return;
  }
  const { scheme } = editor.document.uri;
  if (IGNORED_SCHEMES.has(scheme)) return;

  const location = locate(editor.document);
  if (!location) {
    // Unsaved files and other virtual documents have no path to reference.
    // Record an explicit unsupported status so /ide can explain this instead of
    // reporting a stale or missing selection. No source text is stored.
    persistSelection({ ide: "vscode", timestamp: Date.now(), unsupported: true, scheme });
    return;
  }

  const data: FileSelection = { ...location, ide: "vscode", timestamp: Date.now() };
  const ranges = lineRanges(editor.selections);
  if (ranges.length > 0) data.ranges = ranges;
  const counterpart = diffCounterpart(editor.document.uri);
  const against = counterpart && locateUri(counterpart);
  // The other side's version lets the agent reproduce the diff. Compare with Saved puts the saved
  // file against its own unsaved edits, so there is no other version to name.
  if (against && !sameLocation(against, location)) data.diffAgainst = against;
  persistSelection(data);
}

function refreshSelection() {
  if (lastWritten && ownsSelectionFile()) persistSelection({ ...lastWritten.data, timestamp: Date.now() });
}

function scheduleSelection() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    writeSelection();
  }, 100);
}

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection(scheduleSelection),
    vscode.window.onDidChangeActiveTextEditor(scheduleSelection),
    vscode.window.onDidChangeActiveNotebookEditor(scheduleSelection),
    vscode.window.onDidChangeWindowState(state => {
      if (state.focused) scheduleSelection();
    }),
    // Edits (including Pi's) can move the selected lines.
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document === vscode.window.activeTextEditor?.document) scheduleSelection();
    }),
  );
  refreshTimer = setInterval(refreshSelection, REFRESH_INTERVAL_MS);
  writeSelection();
}

export function deactivate() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = undefined;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = undefined;
  clearSelection();
}
