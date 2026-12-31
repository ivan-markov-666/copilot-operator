'use client';

/**
 * The explorer, on the workbench's left: the files of the open project folder, or its git, as an IDE's Source Control
 * view: the changes, staged and not, and the branch's commits. The tree of sessions and tasks went with the sessions
 * (2026-10-20).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type BranchChanges, type GitArea, type GitFile, type Workspace, type WorkspaceGit, type WorkspaceProject } from '../../lib/api';
import { folderKey } from '../../lib/drafts';
import { BranchSection } from './branchChanges';
import { GitActions } from './gitActions';
import { useGitBase } from '../../lib/gitBase';
import { usePoll } from '../../lib/usePoll';
import { useT, useFmtTime } from '../../lib/i18n';
import type { SideView, Tab } from './workbench';
import { FileIcon } from './fileIcon';
import { BranchIcon } from '../branchIcon';

/** The file a kept tab asked to be shown among the files (its double click, 2026-10-29); `n` asks again for the same one. */
export type Reveal = { path: string; n: number; /** The project it is in, when not the open one. */ dir?: string };

type ViewProps = {
  onOpen: (tab: Tab) => void;
  workspace: Workspace | null;
  /** The projects of Settings (operator, 2026-12-31: "a second project beside the first, not in its place"). */
  projects: WorkspaceProject[] | null;
  onOpenFolder: () => void;
  onAddFolder: () => void;
  /** New conversations work in this project from now on. */
  onWorkHere: (dir: string) => void;
  /** Moves the panel (see `panelGrip.tsx`). */
  grip?: React.ReactNode;
};

export function Explorer({ view, reveal, ...rest }: ViewProps & { view: SideView; reveal?: Reveal | null }) {
  return view === 'commits' ? <GitView {...rest} /> : <Files {...rest} reveal={reveal} />;
}

/** Which projects are folded or not in a view, as left in this browser. */
const OPEN_KEY = 'cop.projects.open';
function openKept(): Record<string, boolean> {
  try {
    return (JSON.parse(window.localStorage.getItem(OPEN_KEY) ?? '{}') ?? {}) as Record<string, boolean>;
  } catch {
    return {};
  }
}

/**
 * One project of several, under its name and its branch: folded away or not, the one the chat works in marked, one for
 * reference only said to be one, any other with "Work here". What is in it is read only while it can be seen, and stays
 * as it was when it is folded.
 */
function ProjectSection({ view, project, first, reveal, onWorkHere, children }: { view: 'files' | 'git'; project: WorkspaceProject; /** Open when nothing was chosen for it yet. */ first: boolean; reveal?: number; onWorkHere: (dir: string) => void; children: (shown: boolean) => React.ReactNode }) {
  const { t } = useT();
  const key = `${view}:${folderKey(project.dir)}`;
  const [chosen, setChosen] = useState<boolean | null>(() => openKept()[key] ?? null);
  const open = chosen ?? first;
  const seen = useRef(false);
  if (open) seen.current = true;
  const set = (v: boolean): void => {
    setChosen(v);
    try {
      window.localStorage.setItem(OPEN_KEY, JSON.stringify({ ...openKept(), [key]: v }));
    } catch {
      /* kept for this visit only */
    }
  };
  // A file of it asked to be shown opens it.
  useEffect(() => {
    if (reveal) setChosen(true);
  }, [reveal]);
  return (
    <section className={`wb-project${project.active ? ' active' : ''}`} data-project={project.dir} aria-label={project.name}>
      <div className="wb-project-head">
        <button type="button" className="wb-project-name" aria-expanded={open} onClick={() => set(!open)} title={project.dir}>
          <span className="wb-chev" aria-hidden="true">{open ? '▾' : '▸'}</span>
          <strong>{project.name}</strong>
          {project.branch && (
            <span className="muted small wb-project-branch">
              <BranchIcon /> {project.branch}
            </span>
          )}
        </button>
        {project.active ? (
          <span className="wb-project-tag here" title={t('wb.worksHereWhy')}>{t('wb.worksHere')}</span>
        ) : project.readOnly ? (
          <span className="wb-project-tag" title={t('proj.readOnly')}>{t('wb.referenceTag')}</span>
        ) : project.ok ? (
          <button type="button" className="quiet small wb-project-work" onClick={() => onWorkHere(project.dir)} title={t('wb.workHereWhy')}>{t('wb.workHere')}</button>
        ) : null}
      </div>
      {seen.current && <div hidden={!open}>{project.ok ? children(open) : <p className="err small wb-pad">{project.problem}</p>}</div>}
    </section>
  );
}

function Head({ title, children, grip }: { title: string; children?: React.ReactNode; grip?: React.ReactNode }) {
  return (
    <div className="wb-side-head">
      {grip}
      <h2>{title}</h2>
      <span className="grow" />
      {children}
    </div>
  );
}

/** A folder of the open project, built from the flat list of its files. */
type Dir = { dirs: Map<string, Dir>; files: string[] };
function treeOf(paths: string[]): Dir {
  const root: Dir = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = p.split('/');
    let at = root;
    for (const part of parts.slice(0, -1)) {
      let next = at.dirs.get(part);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        at.dirs.set(part, next);
      }
      at = next;
    }
    at.files.push(p);
  }
  return root;
}
const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'base' });

/**
 * The open project folder as it is on disk (2026-10-17, "like Windsurf"): what the chat works on, every file of
 * it a click from the editor. Read again on demand and every few seconds, so what the chat writes shows up.
 */
function Files({ workspace, projects, onOpen, reveal, onOpenFolder, onAddFolder, onWorkHere, grip }: ViewProps & { reveal?: Reveal | null }) {
  const { t } = useT();
  const [again, setAgain] = useState(0);
  const several = (projects?.length ?? 0) > 1;
  return (
    <div className="wb-tree">
      <Head title={several ? t('wb.projects') : workspace?.ok ? workspace.name : t('wb.files')} grip={grip}>
        <button type="button" className="wb-icon-btn" onClick={onAddFolder} title={t('wb.addFolderWhy')} aria-label={t('wb.addFolder')}>+</button>
        <button type="button" className="wb-icon-btn" onClick={onOpenFolder} title={t('chat.openFolder')} aria-label={t('chat.openFolder')}>⋯</button>
        <button type="button" className="wb-icon-btn" onClick={() => setAgain((n) => n + 1)} title={t('wb.refresh')} aria-label={t('wb.refresh')}>↻</button>
      </Head>
      {several ? (
        projects!.map((p) => {
          const asked = reveal && (reveal.dir ? folderKey(reveal.dir) === folderKey(p.dir) : p.active) ? reveal : null;
          return (
            <ProjectSection key={folderKey(p.dir)} view="files" project={p} first={p.active} reveal={asked?.n} onWorkHere={onWorkHere}>
              {(shown) => <ProjectFiles workspace={p} dir={p.active ? undefined : p.dir} named shown={shown} again={again} reveal={asked} onOpen={onOpen} />}
            </ProjectSection>
          );
        })
      ) : !workspace ? (
        <p className="muted small wb-pad">{t('wb.loading')}</p>
      ) : !workspace.ok ? (
        <div className="wb-pad">
          <p className="small">{workspace.problem}</p>
          <button type="button" className="primary" onClick={onOpenFolder}>{t('chat.openFolder')}</button>
        </div>
      ) : (
        <ProjectFiles workspace={workspace} shown again={again} reveal={reveal} onOpen={onOpen} />
      )}
    </div>
  );
}

/** The files of one project: the open one, or — with `dir` — another of Settings, whose tabs say which it is. */
function ProjectFiles({ workspace, dir, named, shown: visible, again, onOpen, reveal }: { workspace: Workspace; dir?: string; /** One of several: its branch is on its heading. */ named?: boolean; shown: boolean; again: number; onOpen: (tab: Tab) => void; reveal?: Reveal | null }) {
  const { t } = useT();
  const root = useRef<HTMLUListElement | null>(null);
  const at = dir ? { dir } : {};
  const [files, setFiles] = useState<string[] | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  /** The file marked in the tree: the one last opened from it, or shown in it. */
  const [selected, setSelected] = useState('');
  /** A file asked to be shown that the folder does not have now (deleted, or renamed). */
  const [gone, setGone] = useState('');
  const read = () =>
    workspace?.ok
      ? api
          .workspaceFiles(dir)
          .then((r) => {
            setFiles(r.files);
            setErr('');
          })
          .catch((e: unknown) => setErr((e as Error).message))
      : Promise.resolve();
  useEffect(() => {
    setFiles(null);
    void read();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace?.dir, workspace?.ok]);
  // Read again on demand, and as it is opened again after it was folded.
  useEffect(() => {
    if (visible) void read();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [again, visible]);
  usePoll(read, 6000, !!workspace?.ok && visible);

  /*
   * Showing a file (operator, 2026-10-29: "on the double click, show it in the file system on the left"): its folders
   * opened, its row marked and scrolled into view, once the files are read. Each ask once; the next with its own `n`.
   */
  const shown = useRef(0);
  const scrollTo = useRef('');
  useEffect(() => {
    if (!reveal || !files || shown.current === reveal.n) return;
    shown.current = reveal.n;
    if (!files.includes(reveal.path)) {
      setSelected('');
      setGone(reveal.path);
      return;
    }
    setGone('');
    setSelected(reveal.path);
    const parts = reveal.path.split('/');
    setOpen((o) => new Set([...o, ...parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))]));
    scrollTo.current = reveal.path;
  }, [reveal, files]);
  useEffect(() => {
    if (!scrollTo.current) return;
    const row = [...(root.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find((el) => el.dataset.path === scrollTo.current);
    if (!row) return;
    scrollTo.current = '';
    row.scrollIntoView({ block: 'nearest' });
  });

  const toggle = (p: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });
  const render = (dir: Dir, prefix: string): React.ReactNode => (
    <>
      {[...dir.dirs.keys()].sort(byName).map((name) => {
        const p = prefix ? `${prefix}/${name}` : name;
        return (
          <li key={`d:${p}`} role="treeitem" aria-expanded={open.has(p)}>
            <button type="button" className="wb-row" onClick={() => toggle(p)}>
              <span className="wb-chev" aria-hidden="true">{open.has(p) ? '▾' : '▸'}</span>
              <span className="wb-row-name">{name}</span>
            </button>
            {open.has(p) && <ul role="group">{render(dir.dirs.get(name)!, p)}</ul>}
          </li>
        );
      })}
      {[...dir.files].sort((a, b) => byName(a.split('/').pop()!, b.split('/').pop()!)).map((f) => (
        <li key={`f:${f}`} role="treeitem" aria-selected={selected === f}>
          <button
            type="button"
            className={`wb-row file${selected === f ? ' sel' : ''}`}
            data-path={f}
            // A preview, as VS Code opens a file of the explorer; a double click opens it to stay (2026-10-29).
            onClick={() => {
              setSelected(f);
              setGone('');
              onOpen({ kind: 'file', path: f, ...at, preview: true });
            }}
            onDoubleClick={() => onOpen({ kind: 'file', path: f, ...at })}
            title={f}
          >
            <FileIcon path={f} />
            <span className="wb-row-name">{f.split('/').pop()}</span>
          </button>
        </li>
      ))}
    </>
  );

  return (
    <>
      {err ? (
        <p className="err small wb-pad">{err}</p>
      ) : !files ? (
        <p className="muted small wb-pad">{t('wb.loading')}</p>
      ) : (
        <>
          {gone && (
            <p className="muted small wb-pad" role="status">
              {t('wb.revealGone', { name: gone })}
            </p>
          )}
          {!named && <p className="muted small wb-pad" title={workspace.dir}>
            {workspace.branch ? (
              <>
                <BranchIcon /> {workspace.branch}
              </>
            ) : (
              workspace.dir
            )}
          </p>}
          <ul ref={root} className="wb-tree-list" role="tree" aria-label={named ? `${t('wb.files')}: ${workspace.name}` : t('wb.files')}>
            {render(treeOf(files), '')}
          </ul>
        </>
      )}
    </>
  );
}

/**
 * The open folder's git, as an IDE's Source Control view shows it (2026-10-19: "let the Commits button show Git as
 * VS Code does"): the branch and how far it is from the one it follows; the changes, staged and not, each file with
 * its letter and its lines, opening its two versions side by side in the editor; and the branch's commits, each
 * opening to the files it changed, which open the same way. Read again every five seconds, as the chat changes the
 * folder. Since 2026-11-11 the operator's own commit and push too (`gitActions.tsx`): a file staged with its "+" and
 * unstaged with its "−", or all of a list from its heading; it checks out nothing.
 */
function GitView({ workspace, projects, onOpen, onOpenFolder, onWorkHere, grip }: ViewProps) {
  const { t } = useT();
  const [again, setAgain] = useState(0);
  // Each project that may be changed, by itself (2026-12-31); the ones for reference only have nothing to show here.
  const shownHere = (projects ?? []).filter((p) => p.active || !p.readOnly);
  return (
    <div className="wb-tree">
      <Head title={t('git.title')} grip={grip}>
        <button type="button" className="wb-icon-btn" onClick={() => setAgain((n) => n + 1)} title={t('git.refresh')} aria-label={t('git.refresh')} disabled={!workspace?.ok}>
          ↻
        </button>
      </Head>
      {shownHere.length > 1 ? (
        shownHere.map((p) => (
          <ProjectSection key={folderKey(p.dir)} view="git" project={p} first onWorkHere={onWorkHere}>
            {(shown) => <ProjectGit workspace={p} dir={p.active ? undefined : p.dir} named shown={shown} again={again} onOpen={onOpen} />}
          </ProjectSection>
        ))
      ) : !workspace?.ok ? (
        <div className="wb-pad">
          <p className="muted small">{t('git.noFolder')}</p>
          <button type="button" onClick={onOpenFolder}>{t('chat.openFolder')}</button>
        </div>
      ) : (
        <ProjectGit workspace={workspace} shown again={again} onOpen={onOpen} />
      )}
    </div>
  );
}

/** The git of one project: the open one, or — with `dir` — another of Settings. */
function ProjectGit({ workspace, dir, named, shown: visible, again, onOpen: openTab }: { workspace: Workspace; dir?: string; /** One of several: its branch is on its heading. */ named?: boolean; shown: boolean; again: number; onOpen: (tab: Tab) => void }) {
  const { t } = useT();
  const onOpen = (tab: Tab): void => openTab(dir ? { ...tab, dir } : tab);
  const fmt = useFmtTime();
  const [state, setState] = useState<WorkspaceGit | null>(null);
  const [err, setErr] = useState('');
  const [shut, setShut] = useState<Set<string>>(new Set());
  const [opened, setOpened] = useState('');
  const [commitFiles, setCommitFiles] = useState<Map<string, GitFile[] | string>>(new Map());
  /*
   * Everything the branch changed, as a pull request shows it (2026-10-22), against the branch chosen for this folder
   * — kept in this browser, the same choice the Git button counts against — or the one a pull request would go into.
   */
  const [branch, setBranch] = useState<BranchChanges | null>(null);
  const [base, chooseBase] = useGitBase(workspace?.dir ?? '');
  const read = useCallback(
    () =>
      Promise.all([api.workspaceGit(dir), api.workspaceBranch(base || undefined, dir)])
        .then(([g, b]) => {
          setState(g);
          setBranch(b);
          setErr('');
        })
        .catch((e: unknown) => setErr((e as Error).message)),
    [base, dir],
  );
  useEffect(() => {
    setState(null);
    setBranch(null);
    if (workspace?.ok) void read();
  }, [read, workspace?.ok, workspace?.dir]);
  useEffect(() => {
    if (visible) void read();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [again, visible]);
  usePoll(read, 5_000, !!workspace?.ok && visible);

  const toggle = (id: string): void => setShut((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  const openCommit = (sha: string): void => {
    if (opened === sha) {
      setOpened('');
      return;
    }
    setOpened(sha);
    if (!commitFiles.has(sha)) {
      api
        .workspaceCommit(sha, dir)
        .then((c) => setCommitFiles((m) => new Map(m).set(sha, c.files)))
        .catch((e: unknown) => setCommitFiles((m) => new Map(m).set(sha, (e as Error).message)));
    }
  };
  const statusName = (status: string): string => t(`git.status.${status === '!' ? 'conflict' : status}` as 'git.status.M');
  /** Staging or unstaging, from a file's "+" or "−" or a list's heading: the folder's git as it is after. */
  const [staging, setStaging] = useState(false);
  const [stageErr, setStageErr] = useState('');
  const stage = (how: 'stage' | 'unstage', which: string[] | 'all'): void => {
    setStaging(true);
    setStageErr('');
    api
      .gitStage(how, which, dir)
      .then(setState)
      .catch((e: unknown) => setStageErr((e as Error).message))
      .finally(() => setStaging(false));
  };
  /** A file's "+" (a change) or "−" (a staged one), beside its row. */
  const stageButton = (f: GitFile, area: GitArea) =>
    area === 'changes' || area === 'staged' ? (
      <button
        type="button"
        className="wb-icon-btn wb-git-stage"
        onClick={() => stage(area === 'changes' ? 'stage' : 'unstage', [f.path])}
        disabled={staging}
        title={t(area === 'changes' ? 'git.stageFile' : 'git.unstageFile', { path: f.path })}
        aria-label={t(area === 'changes' ? 'git.stageFile' : 'git.unstageFile', { path: f.path })}
      >
        {area === 'changes' ? '+' : '−'}
      </button>
    ) : null;
  const fileRow = (f: GitFile, area: GitArea, commit?: string) => {
    const cut = f.path.lastIndexOf('/');
    return (
      <li key={`${area}:${commit ?? ''}:${f.path}`} className={area === 'changes' || area === 'staged' ? 'wb-git-stageable' : undefined}>
        <button
          type="button"
          className="wb-row wb-git-file"
          // A preview, as VS Code opens a file from Source Control; a double click opens it kept (2026-10-29).
          onClick={() => onOpen({ kind: 'diff', area, path: f.path, ...(commit ? { commit } : {}), preview: true })}
          onDoubleClick={() => onOpen({ kind: 'diff', area, path: f.path, ...(commit ? { commit } : {}) })}
          title={`${f.oldPath ? `${f.oldPath} → ` : ''}${f.path} · ${statusName(f.status)}`}
        >
          <FileIcon path={f.path} />
          <span className="wb-row-name">{f.path.slice(cut + 1)}</span>
          {cut >= 0 && <span className="muted wb-git-dir">{f.path.slice(0, cut)}</span>}
          <span className="grow" />
          <span className="wb-git-counts">
            {f.added < 0 ? (
              t('diff.binaryShort')
            ) : (
              <>
                <span className="plus">+{f.added}</span> <span className="minus">−{f.removed}</span>
              </>
            )}
          </span>
          <span className={`wb-git-status s-${f.status === '!' ? 'conflict' : f.status}`} aria-hidden="true">
            {f.status}
          </span>
        </button>
        {stageButton(f, area)}
      </li>
    );
  };
  /** A list's heading, which folds it; `action` beside it (a list's "Stage all" or "Unstage all"). */
  const section = (id: string, title: string, count: number | null, body: React.ReactNode, action?: React.ReactNode) => (
    <div className="wb-git-section">
      <div className="wb-git-head-row">
        <button type="button" className="wb-git-head" aria-expanded={!shut.has(id)} onClick={() => toggle(id)}>
          <span aria-hidden="true">{shut.has(id) ? '▸' : '▾'}</span> {title}
          {count !== null && <span className="wb-badge">{count}</span>}
        </button>
        {action}
      </div>
      {!shut.has(id) && body}
    </div>
  );
  const allButton = (how: 'stage' | 'unstage') => (
    <button type="button" className="wb-icon-btn wb-git-stage" onClick={() => stage(how, 'all')} disabled={staging} title={t(how === 'stage' ? 'git.stageAll' : 'git.unstageAll')} aria-label={t(how === 'stage' ? 'git.stageAll' : 'git.unstageAll')}>
      {how === 'stage' ? '+' : '−'}
    </button>
  );

  return (
    <>
      {err ? (
        <p className="err small wb-pad">{err}</p>
      ) : !state ? (
        <p className="muted small wb-pad">{t('wb.loading')}</p>
      ) : !state.isRepo ? (
        <p className="muted small wb-pad">{t('git.notRepo')}</p>
      ) : (
        <>
          {(!named || state.upstream) && <p className="small wb-pad wb-git-branch">
            <BranchIcon /> <strong>{state.branch ?? 'HEAD'}</strong>
            {state.upstream && <span className="muted"> · {t('git.upstream', { name: state.upstream.name, ahead: state.upstream.ahead, behind: state.upstream.behind })}</span>}
          </p>}
          <GitActions dir={dir} state={state} onChanged={() => void read()} onOpen={onOpen} />
          {stageErr && (
            <p className="err small wb-pad" role="alert">
              {stageErr}
            </p>
          )}
          {branch &&
            section(
              'branch',
              t('git.branch'),
              branch.problem ? null : branch.files.length,
              <BranchSection data={branch} onBase={chooseBase} statusName={statusName} onOpenFile={(path, keep) => onOpen({ kind: 'diff', area: 'branch', path, ...(branch.base ? { commit: branch.base } : {}), ...(keep ? {} : { preview: true }) })} />,
            )}
          {state.staged.length > 0 && section('staged', t('git.staged'), state.staged.length, <ul className="wb-git-files">{state.staged.map((f) => fileRow(f, 'staged'))}</ul>, allButton('unstage'))}
          {section(
            'changes',
            t('git.changes'),
            state.changes.length,
            state.changes.length === 0 ? <p className="muted small wb-pad">{t('git.noChanges')}</p> : <ul className="wb-git-files">{state.changes.map((f) => fileRow(f, 'changes'))}</ul>,
            state.changes.length > 0 ? allButton('stage') : undefined,
          )}
          {section(
            'commits',
            t('git.commits'),
            null,
            state.commits.length === 0 ? (
              <p className="muted small wb-pad">{t('git.noCommits')}</p>
            ) : (
              <ul className="wb-commits">
                {state.commits.map((c, i) => {
                  const files = commitFiles.get(c.sha);
                  // The branch's own commits, marked; where it left the base, a line that says so (2026-10-22).
                  const mine = !!branch?.mergeBase && branch.commits.includes(c.sha);
                  const startsHere = !!branch?.mergeBase && c.sha === branch.mergeBase && i > 0 && branch.commits.length > 0;
                  return (
                    <li key={c.sha} className={mine ? 'on-branch' : undefined}>
                      {startsHere && (
                        <p className="wb-branch-start small" role="separator">
                          {t('git.branchStart', { base: branch!.base ?? '', sha: c.short })}
                        </p>
                      )}
                      <button type="button" className="wb-row" aria-expanded={opened === c.sha} onClick={() => openCommit(c.sha)} title={mine ? `${c.subject} · ${t('git.onBranch')}` : c.subject}>
                        <span aria-hidden="true">{opened === c.sha ? '▾' : '▸'}</span>
                        <code>{c.short}</code>
                        <span className="wb-row-name">{c.subject}</span>
                      </button>
                      <div className="muted wb-commit-meta">
                        {c.author} · {fmt(c.at)}
                      </div>
                      {opened === c.sha &&
                        (files === undefined ? (
                          <p className="muted small wb-pad">{t('wb.loading')}</p>
                        ) : typeof files === 'string' ? (
                          <p className="err small wb-pad">{files}</p>
                        ) : (
                          <ul className="wb-git-files nested" aria-label={t('git.commitFiles', { sha: c.short })}>
                            {files.map((f) => fileRow(f, 'commit', c.sha))}
                          </ul>
                        ))}
                    </li>
                  );
                })}
              </ul>
            ),
          )}
          {state.moreCommits && <p className="muted small wb-pad">{t('git.more', { n: state.commits.length })}</p>}
        </>
      )}
    </>
  );
}
