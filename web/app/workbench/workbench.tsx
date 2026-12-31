'use client';

/**
 * The workbench: the home screen, laid out as an IDE with a chat beside it (operator's request, 2026-10-14: "make it
 * look like VS Code with a chat bot at the side, like Windsurf"). The open project folder's files, or its git, on the
 * left; the open files and diffs in the middle, with the terminal, the problems and the output of the chat's
 * conversation below them; the chat on the right; a status bar at the bottom; and a command palette on Ctrl+K.
 *
 * Only the chat and Kerrigan are left (2026-10-20: "remove Sessions, the task register and the plan from JSON — not
 * only from the UI, we do not need them; we keep the chat, and Kerrigan, who helps with using it"). The panels'
 * sizes and which are open are kept in this browser.
 */
import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent as ReactDragEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, type Approval, type GitArea, type GitCounts, type Session, type Task, type Workspace, type WorkspaceProject } from '../../lib/api';
import { baseOf, useGitBase } from '../../lib/gitBase';
import { usePoll } from '../../lib/usePoll';
import { discardDraft, folderKey, hasUnkept, keepTabs, readTabs } from '../../lib/drafts';
import { useT } from '../../lib/i18n';
import { NavPair } from '../nav';
import { Explorer } from './explorer';
import { FileView } from './fileView';
import { GitDiff } from './gitDiff';
import { ChatPanel } from './chatPanel';
import { chatThreadShown, type ChatTurn } from './cascade';
import { BottomPanel } from './bottomPanel';
import { StatusBar } from './statusBar';
import { Palette, type PaletteCommand } from './palette';
import { KerriganAbout, KerriganButton } from './kerriganButton';
import { Logo } from '../logo';
import { FileIcon } from './fileIcon';
import { QuickOpen } from './quickOpen';
import { SearchView, type SearchHit } from './searchView';
import type { GoTo } from './fileView';
import { AREA_DRAG, DEFAULT_ORDER, movedTo, orderOf, PanelGrip, type Area } from './panelGrip';
import { confirmDialog } from '../dialog';

export type Tab = (
  | { kind: 'file'; path: string }
  /** A file of the open folder's git, its two versions side by side (see gitDiff.tsx). */
  | { kind: 'diff'; area: GitArea; path: string; commit?: string }
) & {
  /** The project it is in, when not the open one (2026-12-31): the same path of two projects is two tabs. */
  dir?: string;
  /**
   * A preview, as VS Code opens a file with one click (operator, 2026-10-29: from Git, then from the files, the search
   * and Go to File): its name in italics, its place taken by the next file opened that way; a double click on the tab
   * keeps it, and shows the file among the folder's files.
   */
  preview?: boolean;
};
export type SideView = 'files' | 'search' | 'commits';
export type BottomTab = 'terminal' | 'problems' | 'output';

const tabKey = (t: Tab): string => `${t.dir ? `${folderKey(t.dir)}|` : ''}${t.kind === 'diff' ? `d:${t.area}:${t.commit ?? ''}:${t.path}` : `f:${t.path}`}`;
/** A file of a project, as the edits not saved are listed. */
const fileKey = (dir: string, path: string): string => `${folderKey(dir)}|${path}`;

/** Kept in this browser: which panels are open and how big they are. Read with care: storage may be refused. */
/**
 * `side` and `chat` are the widths of the left place and the right one — whichever panel is in them since the panels
 * can be moved (2026-10-21, see `panelGrip.tsx`); `order` is which panel is in which place.
 */
type Layout = { side: number; chat: number; bottom: number; sideOpen: boolean; chatOpen: boolean; bottomOpen: boolean; order: Area[] };
const DEFAULT_LAYOUT: Layout = { side: 290, chat: 420, bottom: 240, sideOpen: true, chatOpen: true, bottomOpen: true, order: DEFAULT_ORDER };
const LAYOUT_KEY = 'cop.workbench.layout';
function readLayout(): Layout {
  try {
    const raw = window.localStorage.getItem(LAYOUT_KEY);
    if (!raw) return DEFAULT_LAYOUT;
    const kept = { ...DEFAULT_LAYOUT, ...(JSON.parse(raw) as Partial<Layout>) };
    return { ...kept, order: orderOf(kept.order) };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

export function Workbench() {
  return (
    <Suspense fallback={null}>
      <WorkbenchInner />
    </Suspense>
  );
}

function WorkbenchInner() {
  const { t } = useT();
  const router = useRouter();
  const [sessions, setSessions] = useState<Array<Session & { running?: boolean }> | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string>('');
  const [side, setSide] = useState<SideView>('files');
  const [problem, setProblem] = useState('');
  /** The open project folder: what the chat works on and the Files view shows. */
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  /** The projects of Settings, side by side in the tree and the Git view (operator, 2026-12-31). */
  const [projects, setProjects] = useState<WorkspaceProject[] | null>(null);
  const openNow = useRef('');
  openNow.current = workspace?.ok ? workspace.dir : '';
  /** The chat's latest message, which the panel under the editor follows; 'new' on a new chat. */
  const [chatTurn, setChatTurn] = useState<ChatTurn>(null);
  const [bottomTab, setBottomTab] = useState<BottomTab>('terminal');
  const [layout, setLayout] = useState<Layout>(DEFAULT_LAYOUT);
  const [palette, setPalette] = useState(false);
  /** Asks the chat composer for the keyboard. */
  const [composeAsk, setComposeAsk] = useState(0);
  /** Asks the chat to show a conversation: the one running, from the status bar. */
  const [showThread, setShowThread] = useState<{ id: string; n: number } | null>(null);
  /** The files open in the editor with edits not saved yet: marked on their tab, and asked about on closing. */
  const [unsaved, setUnsaved] = useState<Set<string>>(new Set());
  const onDirty = useCallback((path: string, dirty: boolean, dir: string) => {
    const mine = (x: Tab): boolean => x.kind === 'file' && x.path === path && folderKey(x.dir ?? openNow.current) === folderKey(dir);
    const key = fileKey(dir, path);
    // A file changed in its tab is kept, as VS Code keeps a preview that is edited.
    if (dirty) setTabs((all) => (all.some((x) => mine(x) && x.preview) ? all.map((x) => (mine(x) ? { ...x, preview: false } : x)) : all));
    setUnsaved((u) => {
      if (u.has(key) === dirty) return u;
      const n = new Set(u);
      if (dirty) n.add(key);
      else n.delete(key);
      return n;
    });
  }, []);

  // Only the chat's conversations: sessions of any other kind, made before 2026-10-20, are not shown anywhere.
  const load = useCallback(
    () =>
      api
        .sessions()
        .then((s) => setSessions(s.filter((x) => x.kind === 'chat')))
        .catch(() => undefined),
    [],
  );
  usePoll(load, 3000);
  const readWorkspace = useCallback(
    () =>
      Promise.all([api.workspace(), api.workspaceProjects().catch(() => null)])
        .then(([w, p]) => {
          setWorkspace(w);
          if (p) setProjects(p);
        })
        .catch(() => undefined),
    [],
  );
  usePoll(readWorkspace, 10_000);
  /*
   * The tabs are the folder's they were opened in (second bug hunt, 2026-11-19): kept in this browser by folder, with
   * every edit not saved (`lib/drafts.ts`), and put back as they were left when that folder is open again — after
   * Settings, a reload, another folder. "Open a folder" kept the tabs of the one before, and Ctrl+S wrote one folder's
   * edit into the other's file of the same name.
   */
  const [tabsDir, setTabsDir] = useState<string | null>(null);
  const openDir = workspace?.ok ? workspace.dir : null;
  useEffect(() => {
    if (!openDir || openDir === tabsDir) return;
    const kept = readTabs(openDir);
    setTabs(kept.tabs);
    setActive(kept.tabs.some((x) => tabKey(x) === kept.active) ? kept.active : kept.tabs[0] ? tabKey(kept.tabs[0]) : '');
    setUnsaved(new Set());
    setTabsDir(openDir);
  }, [openDir, tabsDir]);
  useEffect(() => {
    if (!tabsDir) return;
    keepTabs(tabsDir, tabs.filter((x): x is Tab & { kind: 'file' } => x.kind === 'file').map((x) => ({ kind: 'file', path: x.path, ...(x.dir ? { dir: x.dir } : {}), ...(x.preview ? { preview: true } : {}) })), active);
  }, [tabsDir, tabs, active]);
  // An edit this browser could not keep: the page asks before it is left (a reload, the tab closed, an address typed).
  useEffect(() => {
    const ask = (e: BeforeUnloadEvent): void => {
      if (!hasUnkept()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
  /*
   * Left inside the app with an edit this browser could not keep (third hunt, 2026-11-20): the bar's links, a page of
   * Ctrl+K, another folder — none of them a page unload, so `beforeunload` never asked and the edit was gone.
   */
  useEffect(() => {
    const onClick = (e: MouseEvent): void => {
      if (!hasUnkept() || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      void confirmDialog(t('ed.leaveUnkept')).then((ok) => {
        if (ok) router.push(`${url.pathname}${url.search}${url.hash}`);
      });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [router, t]);
  /** "Add a folder": one more project beside the ones there, in the tree and in Settings; none is replaced (2026-12-31). */
  const addFolder = useCallback(async () => {
    try {
      const pick = await api.browseFolder(workspace?.dir || undefined);
      if (!pick.ok) {
        if (pick.reason) setProblem(pick.reason);
        return;
      }
      await api.addWorkspaceProject(pick.path);
      setProblem('');
      await readWorkspace();
    } catch (e) {
      setProblem((e as Error).message);
    }
  }, [workspace?.dir, readWorkspace]);
  /** "Work here": new conversations work in this project of the tree; the one before stays beside it. */
  const workHere = useCallback(
    async (dir: string) => {
      try {
        if (hasUnkept() && !(await confirmDialog(t('ed.leaveUnkept')))) return;
        await api.openProjectFolder(dir);
        setProblem('');
        await readWorkspace();
      } catch (e) {
        setProblem((e as Error).message);
      }
    },
    [readWorkspace, t],
  );
  /** "Open a folder": the machine's folder dialog, and the folder kept as the project in Settings. */
  const openFolder = useCallback(async () => {
    try {
      if (hasUnkept() && !(await confirmDialog(t('ed.leaveUnkept')))) return;
      const pick = await api.browseFolder(workspace?.dir || undefined);
      // Why the dialog did not open, said (2026-11-19): nothing happened, and nothing said why.
      if (!pick.ok) {
        if (pick.reason) setProblem(pick.reason);
        return;
      }
      await api.openProjectFolder(pick.path);
      setProblem('');
      await readWorkspace();
    } catch (e) {
      setProblem((e as Error).message);
    }
  }, [workspace?.dir, readWorkspace, t]);

  useEffect(() => setLayout(readLayout()), []);
  useEffect(() => {
    try {
      window.localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
    } catch {
      /* a browser that keeps nothing still works, at the default sizes */
    }
  }, [layout]);

  /**
   * A tab opened, or brought to the front. A preview takes the place of the one there is (there is only ever one), or
   * comes last; a tab opened to be kept stays, and keeps one already open as a preview.
   */
  const open = useCallback((asked: Tab) => {
    // A file of the open project says no project: one tab, whichever way it was opened.
    const { dir: from, ...bare } = asked;
    const tab = (from && folderKey(from) !== folderKey(openNow.current) ? asked : bare) as Tab;
    const key = tabKey(tab);
    setTabs((all) => {
      const i = all.findIndex((x) => tabKey(x) === key);
      if (i >= 0) return tab.preview || !all[i]!.preview ? all : all.map((x, j) => (j === i ? { ...x, preview: false } : x));
      if (!tab.preview) return [...all, tab];
      const was = all.findIndex((x) => x.preview);
      return was < 0 ? [...all, tab] : all.map((x, j) => (j === was ? tab : x));
    });
    setActive(key);
  }, []);
  /** The file the Files view is asked to show: expanded to, marked and scrolled into view. */
  const [reveal, setReveal] = useState<{ path: string; n: number; dir?: string } | null>(null);
  /** Go to File (Ctrl+P) open, the line a file was opened at, and the Search view's box asked to take the keys. */
  const [quickOpen, setQuickOpen] = useState(false);
  const [goTo, setGoTo] = useState<(GoTo & { path: string }) | null>(null);
  const [searchAsk, setSearchAsk] = useState(0);
  /** A file opened at a line: a preview, unless `keep` (a double click on a search result). */
  const openAt = useCallback(
    (hit: SearchHit, keep?: boolean) => {
      open({ kind: 'file', path: hit.path, ...(keep ? {} : { preview: true }) });
      setGoTo((g) => ({ path: hit.path, line: hit.line, from: hit.from, to: hit.to, n: (g?.n ?? 0) + 1 }));
    },
    [open],
  );
  const toSearch = (): void => {
    setSide('search');
    setL({ sideOpen: true });
    setSearchAsk((n) => n + 1);
  };
  const close = async (key: string) => {
    const tab = tabs.find((x) => tabKey(x) === key);
    const tabDir = tab?.dir ?? tabsDir ?? '';
    if (tab?.kind === 'file' && unsaved.has(fileKey(tabDir, tab.path))) {
      if (!(await confirmDialog(t('ed.closeUnsaved', { name: tab.path.split('/').pop() ?? tab.path })))) return;
      onDirty(tab.path, false, tabDir);
      if (tabDir) discardDraft(tabDir, tab.path);
    }
    setTabs((all) => {
      const i = all.findIndex((x) => tabKey(x) === key);
      const rest = all.filter((x) => tabKey(x) !== key);
      if (key === active) setActive(rest[Math.max(0, i - 1)] ? tabKey(rest[Math.max(0, i - 1)]!) : '');
      return rest;
    });
  };

  const projectOf = (dir: string): WorkspaceProject | undefined => projects?.find((p) => folderKey(p.dir) === folderKey(dir));
  const activeTab = tabs.find((x) => tabKey(x) === active);
  // The panel follows the chat: its conversation's latest message; on a new chat, nothing yet (2026-10-19).
  const chatSession = chatTurn && chatTurn !== 'new' ? sessions?.find((x) => x.id === chatTurn.sessionId) : undefined;
  const chatTask = chatTurn && chatTurn !== 'new' ? chatSession?.tasks.find((x) => x.id === chatTurn.taskId) : undefined;

  const setL = (patch: Partial<Layout>) => setLayout((l) => ({ ...l, ...patch }));
  /** A tab kept, no longer a preview, and its file shown among the folder's files (operator, 2026-10-29). */
  const keepAndReveal = (key: string): void => {
    const tab = tabs.find((x) => tabKey(x) === key);
    if (!tab) return;
    setTabs((all) => all.map((x) => (tabKey(x) === key && x.preview ? { ...x, preview: false } : x)));
    setSide('files');
    setL({ sideOpen: true });
    setReveal((r) => ({ path: tab.path, ...(tab.dir ? { dir: tab.dir } : {}), n: (r?.n ?? 0) + 1 }));
  };
  const toChat = () => {
    setL({ chatOpen: true });
    setComposeAsk((n) => n + 1);
  };
  /*
   * A question that appears opens the chat on the conversation that asks (operator, 2026-10-27: "if the bot asks
   * something, the focus moves to the question"): the chat's panel opened if it was closed, the conversation shown if
   * another one was. Once for each card, and for the first new one when there are several, so two conversations asking
   * at once do not pass the chat back and forth. The card is then brought into view and lit (see `awaiting.tsx`).
   */
  const greeted = useRef(new Set<string>());
  const showAsking = (a: Approval): boolean => {
    const s = sessions?.find((x) => x.id === a.sessionId);
    if (!s) return false;
    setL({ chatOpen: true });
    /*
     * A worker's step is shown in its lead's conversation; a chat Kerrigan directs is shown in hers too (2026-11-12). The
     * conversations the card is in, from its own up: one of them shown already, the chat stays on it; otherwise the top.
     */
    const chain: string[] = [];
    for (let at: typeof s | undefined = s; at && chain.length < 4; at = sessions?.find((x) => x.id === (at!.workerOf ?? at!.directedBy))) {
      // A worker's own conversation is not one of the chat's list.
      if (!at.workerOf) chain.push(at.id);
    }
    if (chain.includes(chatThreadShown())) return true;
    const thread = chain.at(-1) ?? s.id;
    setShowThread((v) => ({ id: thread, n: (v?.n ?? 0) + 1 }));
    return true;
  };
  const onApprovals = (list: Approval[]): void => {
    // Only once the conversation is known: one not read yet is greeted with the next list. A card Kerrigan is answering
    // does not wait for the operator yet: it is greeted when it does (2026-11-12).
    const fresh = list.filter((a) => !greeted.current.has(a.id) && a.kerrigan?.state !== 'thinking' && !!sessions?.some((x) => x.id === a.sessionId));
    for (const a of fresh) greeted.current.add(a.id);
    if (fresh[0]) showAsking(fresh[0]);
  };
  /** A message of the conversation open in the chat, brought into view: from the problems. */
  const showMessage = (taskId: string) => {
    setL({ chatOpen: true });
    window.setTimeout(() => document.getElementById(`cs-turn-${taskId}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
  };

  // Keys an IDE has: the palette, the side bar, the panel, the chat.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === 'k' || (k === 'p' && e.shiftKey)) {
        e.preventDefault();
        setPalette(true);
      } else if (k === 'p') {
        // Go to File, as in VS Code (2026-10-21).
        e.preventDefault();
        setQuickOpen(true);
      } else if (k === 'f' && e.shiftKey) {
        e.preventDefault();
        toSearch();
      } else if (k === 'e' && e.shiftKey) {
        e.preventDefault();
        setSide('files');
        setL({ sideOpen: true });
      } else if (k === 'b' && !e.shiftKey) {
        e.preventDefault();
        setL({ sideOpen: !layout.sideOpen });
      } else if (k === 'j') {
        e.preventDefault();
        setL({ bottomOpen: !layout.bottomOpen });
      } else if (k === 'l') {
        e.preventDefault();
        toChat();
      }
    };
    /*
     * Heard before the page's own parts (second bug hunt, 2026-11-19): in the editor, Monaco took Ctrl+K (the start of
     * its two-key shortcuts) and Ctrl+L (a line selected) for itself, and the palette and the chat did not open from
     * there. Only the keys handled above are taken; every other one goes on to the editor as before.
     */
    const first = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (!(e.ctrlKey || e.metaKey) || !(k === 'k' || k === 'l') || e.shiftKey || e.altKey) return;
      if (!(e.target as HTMLElement | null)?.closest?.('.monaco-editor')) return;
      e.stopPropagation();
      onKey(e);
    };
    window.addEventListener('keydown', first, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', first, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [layout]);

  const commands = useMemo<PaletteCommand[]>(
    () => [
      { id: 'chat', label: t('wb.cmdChat'), hint: 'Ctrl+L', run: toChat },
      { id: 'side', label: t('wb.cmdSide'), hint: 'Ctrl+B', run: () => setL({ sideOpen: !layout.sideOpen }) },
      { id: 'panel', label: t('wb.cmdPanel'), hint: 'Ctrl+J', run: () => setL({ bottomOpen: !layout.bottomOpen }) },
      { id: 'quick-open', label: t('wb.cmdQuickOpen'), hint: 'Ctrl+P', run: () => setQuickOpen(true) },
      { id: 'search', label: t('wb.cmdSearch'), hint: 'Ctrl+Shift+F', run: toSearch },
      { id: 'layout', label: t('wb.cmdResetLayout'), run: () => setL({ order: DEFAULT_ORDER, side: DEFAULT_LAYOUT.side, chat: DEFAULT_LAYOUT.chat }) },
      { id: 'files', label: t('wb.cmdFiles'), run: () => { setL({ sideOpen: true }); setSide('files'); } },
      { id: 'commits', label: t('wb.cmdCommits'), run: () => { setL({ sideOpen: true }); setSide('commits'); } },
      { id: 'problems', label: t('wb.cmdProblems'), run: () => { setL({ bottomOpen: true }); setBottomTab('problems'); } },
      // The tab's double click, from the keyboard.
      ...(activeTab ? [{ id: 'keep-tab', label: t('wb.cmdKeepTab'), run: () => keepAndReveal(active) }] : []),
      ...(
        [
          ['/queue', 'nav.queue'],
          ['/settings', 'nav.defaults'],
          ['/system', 'nav.system'],
        ] as const
      ).map(([href, key]) => ({ id: `go:${href}`, label: t('wb.cmdGo', { page: t(key) }), href })),
      ...(sessions ?? []).map((s) => ({ id: `c:${s.id}`, label: t('wb.cmdThread', { name: s.name.replace(/^chat: /, '') }), run: () => { setL({ chatOpen: true }); setShowThread((v) => ({ id: s.id, n: (v?.n ?? 0) + 1 })); } })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, t, layout, active, tabs],
  );

  // A panel's grip being dragged, and the panel it is over (2026-10-21, see `panelGrip.tsx`).
  const [dragging, setDragging] = useState(false);
  const [over, setOver] = useState<Area | null>(null);
  /*
   * The three places (2026-10-21): the panels shown, in their order, a splitter between two; the middle place takes
   * what is left, and when the panel there is hidden, the last one shown does.
   */
  const placeOf = (a: Area): number => layout.order.indexOf(a);
  const isShown = (a: Area): boolean => (a === 'side' ? layout.sideOpen : a === 'chat' ? layout.chatOpen : true);
  const shown = layout.order.filter(isShown);
  const widths = shown.map((a) => (placeOf(a) === 1 ? 'minmax(0, 1fr)' : `${placeOf(a) === 0 ? layout.side : layout.chat}px`));
  if (widths.length > 0 && !widths.includes('minmax(0, 1fr)')) widths[widths.length - 1] = 'minmax(0, 1fr)';
  const columns = ['46px', ...widths.flatMap((w, i) => (i === 0 ? [w] : ['5px', w]))].join(' ');
  /** The splitter between two panels shown: it resizes the place at the side, not the middle one. */
  const resize = (left: Area, right: Area) => (d: number) => {
    if (placeOf(left) === 0) setL({ side: clamp(layout.side + d, 180, 820) });
    else if (placeOf(right) === 2) setL({ chat: clamp(layout.chat - d, 260, 820) });
  };
  const moveTo = (a: Area, to: number) => setL({ order: movedTo(layout.order, a, to) });
  const grip = (a: Area, name: string): ReactNode => <PanelGrip area={a} name={name} place={placeOf(a)} onMove={(to) => moveTo(a, to)} onDragging={setDragging} />;
  /** A panel takes another's place when that one's grip is let go of over it. */
  const dropOn = (a: Area) => ({
    'data-area': a,
    'data-drop': t('wb.dropHere'),
    onDragOver: (e: ReactDragEvent<HTMLElement>) => {
      if (!e.dataTransfer.types.includes(AREA_DRAG)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (over !== a) setOver(a);
    },
    onDragLeave: (e: ReactDragEvent<HTMLElement>) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) setOver((o) => (o === a ? null : o));
    },
    onDrop: (e: ReactDragEvent<HTMLElement>) => {
      const from = e.dataTransfer.getData(AREA_DRAG) as Area;
      e.preventDefault();
      setOver(null);
      setDragging(false);
      if (from && from !== a && layout.order.includes(from)) moveTo(from, placeOf(a));
    },
  });
  const dropClass = (a: Area): string => `${dragging ? ' wb-drop' : ''}${over === a ? ' wb-drop-over' : ''}`;

  const style = {
    '--wb-columns': columns,
    '--wb-side': layout.sideOpen ? `${layout.side}px` : '0px',
    '--wb-chat': layout.chatOpen ? `${layout.chat}px` : '0px',
    '--wb-bottom': layout.bottomOpen ? `${layout.bottom}px` : '34px',
  } as CSSProperties;

  /** The three panels, by name; the body puts them in the places `layout.order` says. */
  const panels: Record<Area, ReactNode> = {
    side: (
      <aside key="side" className={`wb-side${dropClass('side')}`} aria-label={t('wb.explorer')} hidden={!layout.sideOpen} {...dropOn('side')}>
        {/* The Search view stays as it was left while the files are shown, as VS Code keeps it; the panel's one grip
            goes to the view that is shown. */}
        <div className="wb-side-view" hidden={side !== 'search'}>
          <SearchView onOpen={openAt} grip={side === 'search' ? grip('side', t('wb.explorer')) : undefined} focusAsk={searchAsk} />
        </div>
        {side !== 'search' && <Explorer view={side} onOpen={open} reveal={reveal} workspace={workspace} projects={projects} onOpenFolder={() => void openFolder()} onAddFolder={() => void addFolder()} onWorkHere={(dir) => void workHere(dir)} grip={grip('side', t('wb.explorer'))} />}
      </aside>
    ),
    center: (
      <section key="center" className={`wb-center${dropClass('center')}`} aria-label={t('wb.editor')} {...dropOn('center')}>
          <div className="wb-tabs" role="tablist" aria-label={t('wb.openTabs')}>
            {grip('center', t('wb.editor'))}
            {tabs.length === 0 && <span className="muted small wb-tabs-empty">{t('wb.noTabs')}</span>}
            {tabs.map((tab) => {
              const key = tabKey(tab);
              const from = tab.dir ? projectOf(tab.dir)?.name ?? tab.dir : '';
              const where = from ? `${from} · ${tab.path}` : tab.path;
              const label =
                tab.kind === 'diff'
                  ? `${tab.path.split('/').pop()} (${tab.area === 'commit' ? (tab.commit ?? '').slice(0, 7) : tab.area === 'branch' ? `⎇ ${tab.commit ?? ''}` : t(tab.area === 'staged' ? 'git.index' : 'git.workingTree')})`
                  : (tab.path.split('/').pop() ?? tab.path);
              return (
                <div key={key} className={`wb-tab${key === active ? ' active' : ''}${tab.preview ? ' preview' : ''}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={key === active}
                    onClick={() => setActive(key)}
                    onDoubleClick={() => keepAndReveal(key)}
                    title={tab.preview ? `${where} · ${t('wb.previewHint')}` : where}
                  >
                    {tab.kind === 'diff' ? <span className="wb-ico" aria-hidden="true">±</span> : <FileIcon path={tab.path} />}
                    <span className="wb-tab-label">{label}</span>
                    {from && <span className="muted small wb-tab-project">{from}</span>}
                    {tab.kind === 'file' && unsaved.has(fileKey(tab.dir ?? tabsDir ?? '', tab.path)) && (
                      <span className="wb-unsaved" title={t('ed.unsaved')} aria-label={t('ed.unsaved')}>●</span>
                    )}
                  </button>
                  <button type="button" className="wb-tab-close" aria-label={t('wb.closeTab', { name: label })} onClick={() => void close(key)}>
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          <div className="wb-editor" role="tabpanel">
            {/* Why "Open a folder" did not open one, over the editor too (third hunt, 2026-11-20): said only on the welcome page. */}
            {problem && activeTab && (
              <div className="wb-problem err small" role="alert">
                <span>{problem}</span>
                <button type="button" className="quiet" onClick={() => setProblem('')}>{t('git.op.dismiss')}</button>
              </div>
            )}
            {!activeTab ? (
              <Welcome workspace={workspace} problem={problem} />
            ) : activeTab.kind === 'diff' ? (
              <GitDiff key={tabKey(activeTab)} dir={activeTab.dir} area={activeTab.area} path={activeTab.path} commit={activeTab.commit} />
            ) : null}
            {/* Every open file stays loaded, hidden when its tab is not in front: an edit not saved yet survives a change of tab. */}
            {tabsDir &&
              tabs.map((tab) =>
                tab.kind === 'file' ? (
                  <div key={`${tabsDir}|${tabKey(tab)}`} className="wb-file-pane" hidden={tabKey(tab) !== active}>
                    <FileView dir={tab.dir ?? tabsDir} path={tab.path} readOnly={!!tab.dir && !!projectOf(tab.dir)?.readOnly} onDirty={onDirty} goTo={!tab.dir && goTo?.path === tab.path ? goTo : undefined} onOpenFile={(p) => open({ kind: 'file', path: p, ...(tab.dir ? { dir: tab.dir } : {}) })} />
                  </div>
                ) : null,
              )}
          </div>
          {layout.bottomOpen && <Splitter axis="y" label={t('wb.resize')} onDrag={(d) => setL({ bottom: clamp(layout.bottom - d, 90, 700) })} />}
          <BottomPanel
            open={layout.bottomOpen}
            onToggle={() => setL({ bottomOpen: !layout.bottomOpen })}
            tab={bottomTab}
            onTab={(b) => { setBottomTab(b); setL({ bottomOpen: true }); }}
            session={chatSession}
            task={chatTask}
            newChat={chatTurn === 'new'}
            onShowMessage={showMessage}
          />
        </section>

      ),
    chat: (
      <aside key="chat" className={`wb-chat${dropClass('chat')}`} aria-label={t('wb.chatPanel')} hidden={!layout.chatOpen} {...dropOn('chat')}>
          <ChatPanel
            workspace={workspace}
            composeAsk={composeAsk}
            showThread={showThread}
            onOpenFile={(path, dir) => open({ kind: 'file', path, ...(dir ? { dir } : {}) })}
            onOpenFolder={() => void openFolder()}
            onTurn={setChatTurn}
            onChange={() => void load()}
            onClose={() => setL({ chatOpen: false })}
            grip={grip('chat', t('wb.chatPanel'))}
          />
        </aside>
    ),
  };

  return (
    <div className="wb" style={style}>
      <header className="wb-top">
        <span className="wb-brand">
          <Logo />
          copilot-operator
        </span>
        <button type="button" className="wb-search" onClick={() => setPalette(true)} title={t('wb.paletteWhy')}>
          <span>{t('wb.palette')}</span>
          <kbd>Ctrl+K</kbd>
        </button>
        <nav className="wb-menu" aria-label={t('nav.label')}>
          {/* The queue on the chat's screen too (operator, 2026-10-24: "the Queue button is not there on the chat's page"). */}
          <Link href="/queue">{t('nav.queue')}</Link>
          <Link href="/settings">{t('nav.defaults')}</Link>
          {/* System on the chat's screen too (operator, 2026-10-20), as it is on every other page. */}
          <Link href="/system">{t('nav.system')}</Link>
          {/* How the page looks, after System and before the language (operator, 2026-10-22: the two swapped), the two as one. */}
          <NavPair />
        </nav>
      </header>

      <div className={`wb-body${layout.sideOpen ? '' : ' no-side'}${layout.chatOpen ? '' : ' no-chat'}`}>
        <ActivityBar side={side} sideOpen={layout.sideOpen} onSide={(v) => { if (v === side && layout.sideOpen) setL({ sideOpen: false }); else { setSide(v); setL({ sideOpen: true }); } }} chatOpen={layout.chatOpen} onChat={() => setL({ chatOpen: !layout.chatOpen })} workspace={workspace} projects={projects} />

        {layout.order.map((a) => {
          const i = shown.indexOf(a);
          const before = i > 0 ? shown[i - 1]! : null;
          return (
            <Fragment key={a}>
              {before && <Splitter axis="x" label={t('wb.resize')} onDrag={resize(before, a)} />}
              {panels[a]}
            </Fragment>
          );
        })}
      </div>

      <StatusBar sessions={sessions ?? []} session={chatSession} workspace={workspace} onShowThread={(id) => { setL({ chatOpen: true }); setShowThread((v) => ({ id, n: (v?.n ?? 0) + 1 })); }} onApprovals={onApprovals} onShowWaiting={showAsking} />
      {palette && <Palette commands={commands} onClose={() => setPalette(false)} />}
      {quickOpen && (
        <QuickOpen
          recent={tabs.filter((x) => x.kind === 'file' && !x.dir).map((x) => x.path).reverse()}
          onOpen={(path, line) => (line ? openAt({ path, line }) : open({ kind: 'file', path, preview: true }))}
          onClose={() => setQuickOpen(false)}
        />
      )}
    </div>
  );
}

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/** The column of icons on the far left: the explorer's two views, the chat beside the work, and how the page looks. */
function ActivityBar({ side, sideOpen, onSide, chatOpen, onChat, workspace, projects }: { side: SideView; sideOpen: boolean; onSide: (v: SideView) => void; chatOpen: boolean; onChat: () => void; workspace: Workspace | null; projects: WorkspaceProject[] | null }) {
  const { t } = useT();
  // `more`: what the button's numbers say, in its title and read after its name; the name itself stays the view's.
  const item = (v: SideView, label: string, icon: ReactNode, more?: { said: string; badges: ReactNode }) => (
    <button
      type="button"
      className={`wb-act${sideOpen && side === v ? ' on' : ''}`}
      aria-pressed={sideOpen && side === v}
      aria-label={label}
      aria-describedby={more?.said ? `wb-act-${v}-said` : undefined}
      title={more?.said ? `${label} · ${more.said}` : label}
      onClick={() => onSide(v)}
    >
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {icon}
      </svg>
      {more?.badges}
      {more?.said && (
        <span id={`wb-act-${v}-said`} className="sr-only">
          {more.said}
        </span>
      )}
    </button>
  );
  /*
   * Two numbers stuck to the Git button (operator, 2026-10-27): above, the files not committed; below, every file
   * changed on this branch, committed or not, against the branch the Git view compares it with. Read every five
   * seconds, as the chat changes the folder; a number that is 0 is not shown, as an IDE's is not.
   */
  const ok = !!workspace?.ok;
  const [base] = useGitBase(ok ? workspace!.dir : '');
  // What is not committed in the other projects that may be changed counts too; the branch's number is the open one's.
  const besides = (projects ?? []).filter((p) => !p.active && !p.readOnly && p.ok).map((p) => p.dir).join('\n');
  const [counts, setCounts] = useState<GitCounts | null>(null);
  const readCounts = useCallback(
    () =>
      Promise.all([api.workspaceGitCounts(base || undefined), ...(besides ? besides.split('\n').map((dir) => api.workspaceGitCounts(baseOf(dir) || undefined, dir).catch(() => null)) : [])])
        .then(([own, ...others]) => setCounts(own && { ...own, isRepo: own.isRepo || others.some((o) => o?.isRepo), uncommitted: own.uncommitted + others.reduce((n, o) => n + (o?.uncommitted ?? 0), 0) }))
        .catch(() => setCounts(null)),
    [base, besides],
  );
  useEffect(() => {
    setCounts(null);
    if (ok) void readCounts();
  }, [readCounts, ok, workspace?.dir]);
  usePoll(readCounts, 5_000, ok);
  const open = counts?.isRepo ? counts.uncommitted : 0;
  const onBranch = counts?.isRepo ? (counts.branch ?? 0) : 0;
  const openSaid = t('git.badgeUncommitted', { n: open });
  const branchSaid = t('git.badgeBranch', { n: onBranch, base: counts?.base ?? '' });
  const gitSaid = [...(open > 0 ? [openSaid] : []), ...(onBranch > 0 ? [branchSaid] : [])].join(' · ');
  const short = (n: number): string => (n > 99 ? '99+' : String(n));
  const gitBadges = (
    <>
      {open > 0 && (
        <span className="wb-act-badge uncommitted" aria-hidden="true">
          {short(open)}
        </span>
      )}
      {onBranch > 0 && (
        <span className="wb-act-badge branch" aria-hidden="true">
          {short(onBranch)}
        </span>
      )}
    </>
  );
  return (
    <nav className="wb-activity" aria-label={t('wb.views')}>
      {item('files', t('wb.viewFiles'), <path d="M4 4h6l2 2h8v14H4z" />)}
      {item('search', t('wb.search'), <><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5 5" /></>)}
      {item('commits', t('wb.viewCommits'), <><circle cx="12" cy="12" r="3" /><path d="M12 3v6M12 15v6" /></>, { said: gitSaid, badges: gitBadges })}
      <span className="grow" />
      <button type="button" className={`wb-act${chatOpen ? ' on' : ''}`} aria-pressed={chatOpen} aria-label={t('wb.toggleChat')} title={`${t('wb.toggleChat')} (Ctrl+L)`} onClick={onChat}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 5h16v11H9l-5 4z" />
        </svg>
      </button>
    </nav>
  );
}

/** A bar between two panels, dragged to resize them; arrow keys move it too. */
function Splitter({ axis, label, onDrag }: { axis: 'x' | 'y'; label: string; onDrag: (delta: number) => void }) {
  const last = useRef<number | null>(null);
  return (
    <div
      className={`wb-split ${axis}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      tabIndex={0}
      onPointerDown={(e) => {
        last.current = axis === 'x' ? e.clientX : e.clientY;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (last.current === null) return;
        const now = axis === 'x' ? e.clientX : e.clientY;
        onDrag(now - last.current);
        last.current = now;
      }}
      onPointerUp={() => (last.current = null)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 12;
        if ((axis === 'x' && e.key === 'ArrowLeft') || (axis === 'y' && e.key === 'ArrowUp')) onDrag(-step);
        if ((axis === 'x' && e.key === 'ArrowRight') || (axis === 'y' && e.key === 'ArrowDown')) onDrag(step);
      }}
    />
  );
}

/** A task's state as a mark the eye can scan down a list; the word is beside it for anyone who cannot see the mark. */
export function StatusMark({ status }: { status: Task['status'] }) {
  const { t } = useT();
  const mark: Record<string, string> = { done: '✓', failed: '✗', blocked: '⊘', 'limit-reached': '⏸', aborted: '■', queued: '○', running: '●', 'waiting-approval': '◐' };
  return (
    <span className={`wb-status s-${status}`} title={t(`status.${status}` as 'status.done')} aria-label={t(`status.${status}` as 'status.done')} role="img">
      {mark[status] ?? '·'}
    </span>
  );
}

/** What the editor shows with nothing open: the folder the chat works on, and Kerrigan to take away. */
function Welcome({ workspace, problem }: { workspace: Workspace | null; problem: string }) {
  const { t } = useT();
  return (
    <div className="wb-welcome">
      <h2>{workspace?.ok ? workspace.name : t('wb.welcome')}</h2>
      <p className="muted">{workspace?.ok ? t('wb.welcomeChat', { dir: workspace.dir }) : t('wb.welcomeWhy')}</p>
      {problem && <p className="err small">{problem}</p>}
      <KerriganButton workspace={workspace} />
      <KerriganAbout />
      <p className="muted small">{t('wb.keys')}</p>
    </div>
  );
}
