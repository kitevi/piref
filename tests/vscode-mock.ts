import { vi } from "vitest";

export interface MockUri {
  scheme: string;
  fsPath: string;
  authority?: string;
  query?: string;
  fragment?: string;
}

/** vscode.Uri for local paths, where fsPath is the path. */
export class Uri implements MockUri {
  readonly scheme: string;
  fsPath: string;
  readonly authority: string;
  readonly query: string;
  readonly fragment: string;

  constructor({ scheme, fsPath, authority = "", query = "", fragment = "" }: MockUri) {
    this.scheme = scheme;
    this.fsPath = fsPath;
    this.authority = authority;
    this.query = query;
    this.fragment = fragment;
  }

  static parse(value: string, strict = false): Uri {
    const match = /^(?:([a-z][\w+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(value);
    if (!match || (strict && !match[1])) throw new Error(`[UriError]: cannot parse ${value}`);
    return new Uri({
      scheme: match[1] ?? "file",
      authority: match[2],
      fsPath: decodeURIComponent(match[3]!),
      query: match[4],
      fragment: match[5],
    });
  }

  with(change: { scheme?: string }): Uri {
    return new Uri({ ...this, ...change });
  }

  toString(): string {
    return `${this.scheme}://${this.authority}${this.fsPath}?${this.query}#${this.fragment}`;
  }
}

export class TabInputTextDiff {
  constructor(readonly original: MockUri, readonly modified: MockUri) {}
}

export interface MockSelection {
  isEmpty: boolean;
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface MockDocument {
  uri: MockUri;
}

export const window = {
  state: { focused: true },
  activeTextEditor: undefined as undefined | {
    document: MockDocument;
    selection: MockSelection;
    selections: MockSelection[];
  },
  activeNotebookEditor: undefined as undefined | { notebook: { uri: MockUri } },
  tabGroups: {
    all: [] as { tabs: unknown[] }[],
    activeTabGroup: { activeTab: undefined as undefined | { input: unknown } },
  },
  onDidChangeTextEditorSelection: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
  onDidChangeActiveTextEditor: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
  onDidChangeActiveNotebookEditor: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
  onDidChangeWindowState: vi.fn((_listener: (state: { focused: boolean }) => void) => ({ dispose: vi.fn() })),
};

export const workspace = {
  notebookDocuments: [] as { uri: MockUri; getCells(): { index: number; document: MockDocument }[] }[],
  onDidChangeTextDocument: vi.fn((_listener: (event: { document: MockDocument }) => void) => ({ dispose: vi.fn() })),
};
