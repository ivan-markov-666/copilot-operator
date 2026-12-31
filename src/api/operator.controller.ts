/**
 * The HTTP surface. Thin on purpose: every route hands straight to the service.
 *
 * Bound to localhost only (see main.ts). There is no authentication because there is no
 * network: this API runs on the operator's own machine and drives that machine's browser.
 *
 * What is here is what the chat and its workbench use, with Settings and Kerrigan (2026-10-20: the sessions, the task
 * register and the plan from JSON were removed, and their routes with them).
 */
import { Body, Controller, Delete, Get, Inject, Param, Post, Put, Query, Res, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import type { Response } from 'express';
import { OperatorService, type SettingsSaved } from './operator.service.js';
import { SettingsUnusableError } from './settings.js';
import { PolicyLockUnusableError } from '../config/lockedPolicy.js';
import { CHANGED_ON_DISK, GONE_FROM_DISK } from '../session/workspace.js';
import { join } from 'node:path';
import { DefaultChatLocators, DefaultPickerLocators, type ChatLocators, type PickerLocators } from '../transport/locators.js';
import { platformTools } from '../exec/platforms.js';
import { readOnlyCapable } from '../exec/readOnly.js';

function fail(e: unknown): never {
  // A settings file or a policy lock that cannot be used is not the request's fault, and every route
  // that reads the settings meets it, wrapped here or not: it is passed on as it is, for the server
  // to answer the same way on all of them (see `server.ts`).
  if (e instanceof SettingsUnusableError || e instanceof PolicyLockUnusableError) throw e;
  throw new BadRequestException((e as Error).message);
}

/** The files a stage or unstage names: `all`, or a list of paths as the Git view lists them. */
function stagedWhich(body: { paths?: unknown; all?: unknown }): string[] | 'all' {
  if (body?.all === true) return 'all';
  if (!Array.isArray(body?.paths) || body.paths.length === 0 || !body.paths.every((p) => typeof p === 'string' && p.length > 0 && p.length < 4096)) {
    throw new BadRequestException('paths must be a list of the files to stage or unstage, or all: true');
  }
  return (body.paths as string[]).slice(0, 5000);
}

/**
 * `fail` for a route that writes its own response, as the downloads do: the request's own problem
 * as plain text with a 400, and a settings file or a policy lock that cannot be used passed on to
 * the server's answer for it. Each download answered both itself, so a broken file came back as a
 * bad request there and as a 409 everywhere else.
 */
function failText(res: Response, e: unknown): void {
  if (e instanceof SettingsUnusableError || e instanceof PolicyLockUnusableError) throw e;
  res.status(400).send((e as Error).message);
}

/**
 * A `content-disposition` header a session name cannot break.
 *
 * Header values are ASCII. A session called "тест4" produced a file name with Cyrillic in it,
 * and Node refused to send the header at all, so the download failed with an error that said
 * nothing about names. The fix is the standard pair: an ASCII fallback for anything old, and
 * `filename*` with the real name percent-encoded for every current browser.
 */
function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

@Controller()
export class OperatorController {
  /*
   * Named explicitly rather than read from the parameter's type. Nest normally learns what to inject
   * from the metadata `tsc` emits for a decorated class, and that metadata exists only when the code
   * was compiled by `tsc`: run through tsx or any other esbuild-based loader — which is how every
   * check in test/ runs, including the ones that start this API — the type is gone and `ops` arrived
   * as undefined, so every route failed with a TypeError. With the token named, both ways work.
   */
  constructor(@Inject(OperatorService) private readonly ops: OperatorService) {}

  @Get('health')
  health(): { ok: true; time: string } {
    return { ok: true, time: new Date().toISOString() };
  }

  @Get('doctor')
  doctor(): Promise<Record<string, unknown>> {
    return this.ops.doctor();
  }

  // --- settings ---------------------------------------------------------------------------

  @Get('settings')
  async settings(): Promise<{
    raw: Record<string, unknown>;
    defaults: unknown;
    resolved: unknown;
    picker: { defaults: PickerLocators; dirs: { run: string; read: string } };
    chat: { defaults: ChatLocators };
    programs: { platforms: Record<string, string>; readOnly: string[]; inForce: string[] };
    scripts: { inForce: Record<string, { own: boolean; written: boolean }>; writtenScripts: 'ask' | 'run' };
  }> {
    const [raw, defaults, resolved] = await Promise.all([this.ops.settings.raw(), this.ops.settings.defaults(), this.ops.settings.load()]);
    /*
     * The model menu's locators (2026-10-24): their defaults, which Settings shows and puts back, and where the
     * pictures of a choice are kept — a run's beside its browser's other files, a reading of the list in its own.
     */
    const picker = { defaults: DefaultPickerLocators, dirs: { run: join(resolved.resolved.runsDir, '_browser'), read: join(resolved.resolved.runsDir, '_models') } };
    /*
     * The programs the bot may start (2026-10-26): which of them reach a platform with the operator's access, which can
     * be set to read only, and the list in force, which a policy lock may have narrowed.
     */
    const programs = { platforms: platformTools(), readOnly: readOnlyCapable(), inForce: resolved.execution.allowedPrograms };
    // The scripts the bot may run, as in force (2026-10-27): a lock may have emptied the boxes for its own.
    const scripts = { inForce: resolved.execution.scripts, writtenScripts: resolved.execution.writtenScripts };
    // The chat page's own locators (2026-11-17): their defaults, which Settings shows and puts back.
    const chat = { defaults: DefaultChatLocators };
    return { raw, defaults, resolved: resolved.resolved, picker, chat, programs, scripts };
  }

  /** Saved, and taken at once by the work going on where it can be (2026-11-03): the answer says what was, and what waits. */
  @Put('settings')
  async saveSettings(@Body() body: Record<string, unknown>): Promise<SettingsSaved> {
    return await this.ops.saveSettings(body).catch(fail);
  }

  // --- level 1 ----------------------------------------------------------------------------

  /** The contract the bot gives Copilot, as it ships: shown in Settings to read, changed only by an update of the bot. */
  @Get('level1')
  level1(): Promise<{ content: string }> {
    return this.ops.getLevel1();
  }

  // --- Kerrigan -------------------------------------------------------------------------------

  /** Kerrigan, the persona to give another chat: what copilot-operator is and how a task is best written for it. */
  @Get('kerrigan')
  kerrigan(@Query('lang') lang?: string, @Query('skill') skill?: string): Promise<unknown> {
    // Any language code of the interface: in one she is not written out in, the page fills in the controls' names.
    const code = typeof lang === 'string' && /^[a-z]{2,3}$/.test(lang) ? lang : 'en';
    // `skill`: the one chosen beside her button, whose instructions go with her text (2026-10-26).
    return this.ops.kerrigan(code, typeof skill === 'string' && skill.trim() ? skill : undefined).catch(fail);
  }

  // --- the chat's conversations (sessions of kind `chat`) -------------------------------------

  @Get('sessions')
  sessions(): Promise<unknown> {
    return this.ops.listSessions();
  }

  @Get('sessions/:id')
  async session(@Param('id') id: string): Promise<unknown> {
    const s = await this.ops.getSession(id);
    if (!s) throw new NotFoundException();
    return s;
  }

  /** The conversation's model, chosen in the chat (and the rest of a session's settings). */
  @Put('sessions/:id')
  updateSession(@Param('id') id: string, @Body() body: Record<string, unknown>): Promise<unknown> {
    return this.ops.updateSession(id, body as never).catch(fail);
  }

  /** The attempt as a story: what was sent, answered, run and how it ended. `run` picks an earlier attempt. */
  @Get('sessions/:id/tasks/:taskId/story')
  async taskStory(@Param('id') id: string, @Param('taskId') taskId: string, @Query('run') run?: string): Promise<unknown> {
    const story = await this.ops.taskStory(id, taskId, run);
    if (!story) throw new NotFoundException('This task has not run yet, or that attempt is not its own.');
    return story;
  }

  /**
   * What a task changed: the files between the commit it started from and the one it produced.
   * `run` picks an earlier attempt. See `taskChanges`.
   */
  @Get('sessions/:id/tasks/:taskId/changes')
  taskChanges(@Param('id') id: string, @Param('taskId') taskId: string, @Query('run') run?: string): Promise<unknown> {
    return this.ops.taskChanges(id, taskId, run?.trim() || undefined).catch(fail);
  }

  /** One of those files, before and after. Only a file the task changed can be asked for. */
  @Get('sessions/:id/tasks/:taskId/changes/file')
  taskChangeFile(
    @Param('id') id: string,
    @Param('taskId') taskId: string,
    @Query('path') path?: string,
    @Query('run') run?: string,
  ): Promise<unknown> {
    if (!path) throw new BadRequestException('path is required');
    return this.ops.taskChangeFile(id, taskId, path, run?.trim() || undefined).catch(fail);
  }

  /** One task's whole exchange with Copilot, as a JSON file (see `taskExchange.ts`). */
  @Get('sessions/:id/tasks/:taskId/exchange')
  async taskExchange(@Param('id') id: string, @Param('taskId') taskId: string, @Res() res: Response): Promise<void> {
    try {
      const { fileName, content } = await this.ops.taskExchange(id, taskId);
      res.type('application/json; charset=utf-8');
      res.setHeader('content-disposition', contentDisposition(fileName));
      res.send(content);
    } catch (e) {
      failText(res, e);
    }
  }

  @Get('sessions/:id/events')
  events(@Param('id') id: string): unknown {
    return this.ops.recentEvents(id);
  }

  // --- run control ------------------------------------------------------------------------

  @Post('sessions/:id/start')
  start(@Param('id') id: string, @Body() body: { mode?: 'confirm' | 'unattended' }): Promise<unknown> {
    return this.ops.start(id, body?.mode === 'unattended' ? 'unattended' : 'confirm');
  }

  /** Starts that did not get as far as a first task, newest first; `unanswered=1` only those no press was answered with. */
  @Get('start/failures')
  startFailures(@Query('unanswered') unanswered?: string): unknown {
    return this.ops.recentStartFailures(unanswered === '1' || unanswered === 'true');
  }

  /**
   * The chat's locators that found nothing where the bot needed them (2026-11-17): the last time for each, whether it
   * has been changed in Settings since, and the text for a chatbot. Read by the banner on every page and by Settings.
   */
  @Get('locators/failures')
  locatorFailures(): Promise<unknown> {
    return this.ops.listLocatorFailures();
  }

  /**
   * The page's HTML kept with one, to hand to a chatbot. Always a download, never a page of this origin: what the page
   * held is not this program's, however much of it was taken out.
   */
  @Get('locators/failures/:key/html')
  async locatorFailureHtml(@Param('key') key: string, @Res() res: Response): Promise<void> {
    try {
      const { fileName, content } = await this.ops.locatorFailureHtml(key);
      res.type('application/octet-stream');
      res.setHeader('content-disposition', contentDisposition(fileName));
      res.setHeader('x-content-type-options', 'nosniff');
      res.send(Buffer.from(content, 'utf8'));
    } catch (e) {
      failText(res, e);
    }
  }

  /**
   * The one file for a chatbot (2026-11-18): everything it needs to give the right locator, the piece of the page and
   * the whole page included (see `session/chatbotFile.ts`). A download, like the HTML; `lang` is the language the
   * chatbot is told to speak to the operator in.
   */
  @Get('locators/failures/:key/chatbot')
  async locatorFailureChatbotFile(@Param('key') key: string, @Query('lang') lang: string | undefined, @Res() res: Response): Promise<void> {
    try {
      const { fileName, content } = await this.ops.locatorFailureChatbotFile(key, typeof lang === 'string' ? lang.slice(0, 8) : undefined);
      res.type('application/octet-stream');
      res.setHeader('content-disposition', contentDisposition(fileName));
      res.setHeader('x-content-type-options', 'nosniff');
      res.send(Buffer.from(content, 'utf8'));
    } catch (e) {
      failText(res, e);
    }
  }

  /**
   * "Check the locators" (2026-11-17): the Copilot window opened, each of the chat's locators looked for, and what each
   * found. Takes as long as the window takes to open, a sign-in included.
   */
  @Post('locators/check')
  checkLocators(): Promise<unknown> {
    return this.ops.checkLocators().catch(fail);
  }

  /** Closed by the operator: its banner and its red go. */
  @Delete('locators/failures/:key')
  async dismissLocatorFailure(@Param('key') key: string): Promise<{ dismissed: boolean }> {
    return { dismissed: await this.ops.locatorFailures.dismiss(key) };
  }

  /** One of them as a text file: the error, where it stopped, the run's record, the events and the console. */
  @Get('start/failures/:id/report')
  async startFailureReport(@Param('id') id: string, @Res() res: Response): Promise<void> {
    try {
      const { fileName, content } = await this.ops.startFailureReport(id);
      res.type('text/plain; charset=utf-8');
      res.setHeader('content-disposition', contentDisposition(fileName));
      res.send(content);
    } catch (e) {
      failText(res, e);
    }
  }

  /** How much an export of the bot's folder would hold (2026-10-23). */
  @Get('home/export/size')
  exportSize(): unknown {
    return this.ops.exportSizes();
  }

  /** Everything the bot has kept, as a .zip: `data/`, and `runs/` with `?runs=1`. See `config/exportHome.ts`. */
  @Get('home/export')
  async exportHome(@Query('runs') runs: string | undefined, @Res() res: Response): Promise<void> {
    try {
      const { fileName, write } = this.ops.exportHome(runs === '1' || runs === 'true');
      res.type('application/zip');
      res.setHeader('content-disposition', contentDisposition(fileName));
      // Sent as it is written (2026-11-19), so its length is not known beforehand.
      await write(res);
      res.end();
    } catch (e) {
      if (!res.headersSent) failText(res, e);
      else res.destroy(e as Error);
    }
  }

  /** What the bot's console showed, the latest lines, as a text file. See `log/terminal.ts`. */
  @Get('terminal')
  async terminal(@Res() res: Response): Promise<void> {
    try {
      const { fileName, content } = await this.ops.terminalReport();
      res.type('text/plain; charset=utf-8');
      res.setHeader('content-disposition', contentDisposition(fileName));
      res.send(content);
    } catch (e) {
      failText(res, e);
    }
  }

  @Post('sessions/:id/stop')
  stop(@Param('id') id: string): Promise<unknown> {
    return this.ops.stop(id);
  }

  /** "Pause": the running work holds at its next message or command. */
  @Post('sessions/:id/pause')
  pause(@Param('id') id: string): unknown {
    try {
      return this.ops.pause(id);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  /** "Continue": the paused work goes on. */
  @Post('sessions/:id/resume')
  resume(@Param('id') id: string): unknown {
    return this.ops.resume(id);
  }

  // --- the workspace and its chat ---------------------------------------------------------------

  /** The project folder the workbench has open, its files on disk, and one of them. */
  @Get('workspace')
  workspace(): Promise<unknown> {
    return this.ops.workspace().catch(fail);
  }

  /** The projects of Settings side by side, for the tree and the Git view (2026-12-31); and one more added to them. */
  @Get('workspace/projects')
  workspaceProjects(): Promise<unknown> {
    return this.ops.workspaceProjects().catch(fail);
  }

  @Post('workspace/projects')
  addWorkspaceProject(@Body() body: { dir?: unknown } = {}): Promise<unknown> {
    if (typeof body?.dir !== 'string' || !body.dir.trim()) throw new BadRequestException('dir is required');
    return this.ops.addWorkspaceProject(body.dir).catch(fail);
  }

  @Get('workspace/files')
  workspaceFiles(@Query('dir') dir?: string): Promise<unknown> {
    return this.ops.workspaceFiles(dir || undefined).catch(fail);
  }

  /** The folder's code searched, as VS Code's Search view (2026-10-21): the text, and its options as 1 or nothing. */
  @Get('workspace/search')
  workspaceSearch(
    @Query('q') q?: string,
    @Query('case') matchCase?: string,
    @Query('word') wholeWord?: string,
    @Query('regex') regex?: string,
    @Query('include') include?: string,
    @Query('exclude') exclude?: string,
  ): Promise<unknown> {
    const on = (v?: string): boolean => v === '1' || v === 'true';
    return this.ops.workspaceSearch(q ?? '', { matchCase: on(matchCase), wholeWord: on(wholeWord), regex: on(regex), include: include ?? '', exclude: exclude ?? '' }).catch(fail);
  }

  /** A picture of the folder, for a Markdown preview (2026-10-21). Served so it can only be shown, never run. */
  @Get('workspace/raw')
  async workspaceRaw(@Query('path') path: string | undefined, @Query('dir') dir: string | undefined, @Res() res: Response): Promise<void> {
    if (!path) throw new BadRequestException('path is required');
    const r = await this.ops.workspaceRaw(path, dir || undefined).catch(fail);
    res.setHeader('Content-Type', r.type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'no-store');
    res.end(r.bytes);
  }

  @Get('workspace/file')
  workspaceFile(@Query('path') path?: string, @Query('dir') dir?: string): Promise<unknown> {
    if (!path) throw new BadRequestException('path is required');
    return this.ops.workspaceFile(path, dir || undefined).catch((e: unknown) => {
      // Not there: 404, so the editor can tell it from a refusal (2026-11-19).
      if ((e as { code?: string }).code === GONE_FROM_DISK) throw new NotFoundException((e as Error).message);
      return fail(e);
    });
  }

  /**
   * The editor saving a file of the open folder. `base` is the version it was opened at; a file changed on disk since
   * is refused with 409, so the page can offer to read it again or to save over it (by sending no `base`).
   */
  @Put('workspace/file')
  async saveWorkspaceFile(@Body() body: { path?: unknown; text?: unknown; base?: unknown; dir?: unknown; again?: unknown } = {}): Promise<unknown> {
    if (typeof body?.path !== 'string' || !body.path) throw new BadRequestException('path is required');
    if (typeof body.text !== 'string') throw new BadRequestException('text is required');
    try {
      return await this.ops.saveWorkspaceFile(body.path, body.text, typeof body.base === 'string' && body.base ? body.base : undefined, typeof body.dir === 'string' && body.dir ? body.dir : undefined, body.again === true);
    } catch (e) {
      if ((e as { code?: string }).code === CHANGED_ON_DISK) throw new ConflictException((e as Error).message);
      if ((e as { code?: string }).code === GONE_FROM_DISK) throw new NotFoundException((e as Error).message);
      fail(e);
    }
  }

  /** The open folder's git: the changes, staged and not, and the branch's commits. Read-only. */
  /**
   * The bot's folder, chosen on the System page (2026-10-22): `dir` a folder, or null for the default; `copy` to copy
   * what is in the folder now. Read at the bot's next start.
   */
  @Put('home')
  setHome(@Body() body: { dir?: unknown; copy?: unknown } = {}): Promise<unknown> {
    if (body.dir !== null && typeof body.dir !== 'string') throw new BadRequestException('dir must be the path of a folder, or null for the default');
    return this.ops.setHome(body.dir === null ? null : (body.dir as string), body.copy === true).catch(fail);
  }

  @Get('workspace/git')
  workspaceGit(@Query('dir') dir?: string): Promise<unknown> {
    return this.ops.workspaceGit(dir || undefined).catch(fail);
  }

  /**
   * A new branch from main, from the chat (2026-10-26): what it would start from — `fetch` true fetches the remote's
   * main first, through Git's own password window when it asks — and then the branch made, the uncommitted changes
   * taken to it (`carry: take`), put aside (`carry: aside`) or committed on the branch it is on (`carry: commit`, with
   * `message`), after checking the folder is what the preview read.
   */
  @Post('workspace/new-branch/preview')
  newBranchPreview(@Body() body: { fetch?: unknown } = {}): Promise<unknown> {
    return this.ops.newBranchPreview(body?.fetch !== false).catch(fail);
  }

  @Post('workspace/new-branch')
  newBranchCreate(@Body() body: { name?: unknown; carry?: unknown; fingerprint?: unknown; message?: unknown } = {}): Promise<unknown> {
    return this.ops.newBranchCreate(body ?? {}).catch(fail);
  }

  /** Everything the branch changed against `base` (a branch of the list it gives), as a pull request shows it. Read-only. */
  @Get('workspace/git/branch')
  workspaceBranch(@Query('base') base?: string, @Query('dir') dir?: string): Promise<unknown> {
    return this.ops.workspaceBranch(base || undefined, dir || undefined).catch(fail);
  }

  /** The two numbers on the Git button: files not committed, and files on this branch against `base`. Read-only. */
  @Get('workspace/git/counts')
  workspaceGitCounts(@Query('base') base?: string, @Query('dir') dir?: string): Promise<unknown> {
    return this.ops.workspaceGitCounts(base || undefined, dir || undefined).catch(fail);
  }

  /**
   * The operator's own git from the Git view (2026-11-11, see `vcs/operatorGit.ts`): files of its lists staged or
   * unstaged (`paths`, or `all`); a commit (`message`, `all` to commit everything) and a push, each started and then
   * followed through `workspace/git/op`; `hooks: 'skip'` runs neither without the project's hooks, `trust` runs the ones
   * named (path and hash, as the view showed them) although they are not the project's own. Refused while a task, the
   * queue or another commit or push is at work in the folder.
   */
  @Post('workspace/git/stage')
  gitStage(@Body() body: { paths?: unknown; all?: unknown } = {}, @Query('dir') dir?: string): Promise<unknown> {
    return this.ops.gitStage('stage', stagedWhich(body), dir || undefined).catch(fail);
  }

  @Post('workspace/git/unstage')
  gitUnstage(@Body() body: { paths?: unknown; all?: unknown } = {}, @Query('dir') dir?: string): Promise<unknown> {
    return this.ops.gitStage('unstage', stagedWhich(body), dir || undefined).catch(fail);
  }

  @Post('workspace/git/commit')
  gitCommit(@Body() body: { message?: unknown; all?: unknown; hooks?: unknown; trust?: unknown } = {}, @Query('dir') dir?: string): Promise<unknown> {
    return this.ops.gitCommit(body ?? {}, dir || undefined).catch(fail);
  }

  @Post('workspace/git/push')
  gitPush(@Body() body: { hooks?: unknown; trust?: unknown } = {}, @Query('dir') dir?: string): Promise<unknown> {
    return this.ops.gitPush(body ?? {}, dir || undefined).catch(fail);
  }

  /** The commit or push running now, or the last one: `{ op: null }` before the first. */
  @Get('workspace/git/op')
  gitOp(): { op: unknown } {
    return { op: this.ops.gitOpState() };
  }

  /** The operator's name and e-mail as git has them; and set, here (`global` false) or for every repository. */
  @Get('workspace/git/identity')
  gitIdentity(@Query('dir') dir?: string): Promise<unknown> {
    return this.ops.gitIdentity(dir || undefined).catch(fail);
  }

  @Put('workspace/git/identity')
  setGitIdentity(@Body() body: { name?: unknown; email?: unknown; global?: unknown } = {}, @Query('dir') dir?: string): Promise<unknown> {
    return this.ops.setGitIdentity(body ?? {}, dir || undefined).catch(fail);
  }

  @Get('workspace/git/commit')
  workspaceCommit(@Query('sha') sha?: string, @Query('dir') dir?: string): Promise<unknown> {
    if (!sha) throw new BadRequestException('sha is required');
    return this.ops.workspaceCommit(sha, dir || undefined).catch(fail);
  }

  /** A file of those lists, its two versions: `area` staged, changes, commit (with `commit`) or branch (`commit`: the base). */
  @Get('workspace/git/file')
  workspaceGitFile(@Query('area') area?: string, @Query('path') path?: string, @Query('commit') commit?: string, @Query('dir') dir?: string): Promise<unknown> {
    if (!path) throw new BadRequestException('path is required');
    if (area !== 'staged' && area !== 'changes' && area !== 'commit' && area !== 'branch') throw new BadRequestException('area must be staged, changes, commit or branch');
    if (area === 'commit' && !commit) throw new BadRequestException('commit is required');
    return this.ops.workspaceGitFile(area, path, commit, dir || undefined).catch(fail);
  }

  /** The chat's conversations, newest first. */
  @Get('chat/threads')
  chatThreads(): Promise<unknown> {
    return this.ops.chatThreads().catch(fail);
  }

  /** A message in the chat: a task of its conversation (made in the open folder if there is none), or a note while it works. */
  @Post('chat')
  chatSend(@Body() body: { text?: unknown; threadId?: unknown; model?: unknown; manualModel?: unknown; lang?: unknown; planMode?: unknown; review?: unknown; reviewModel?: unknown; lead?: unknown; workerModel?: unknown; workerManualModel?: unknown; skill?: unknown; kerrigan?: unknown; chatModel?: unknown; chatManualModel?: unknown; kerriganHow?: unknown; noSkill?: unknown } = {}): Promise<unknown> {
    if (typeof body?.text !== 'string' || !body.text.trim()) throw new BadRequestException('text is required');
    return this.ops
      .chatSend({
        text: body.text,
        ...(typeof body.threadId === 'string' && body.threadId ? { threadId: body.threadId } : {}),
        ...(typeof body.model === 'string' && body.model.trim() ? { model: body.model } : {}),
        ...(body.manualModel === true ? { manualModel: true } : {}),
        // The page's language, any of the interface's (`web/lib/lang/languages.ts`): the window's card says it in it.
        ...(typeof body.lang === 'string' && /^[a-z]{2,3}$/.test(body.lang) ? { lang: body.lang } : {}),
        ...(body.planMode === true ? { planMode: true } : {}),
        ...(typeof body.review === 'boolean' ? { review: body.review } : {}),
        // The review's model, chosen beside the box (2026-10-21); left out, Settings' review model.
        ...(typeof body.reviewModel === 'string' && body.reviewModel.trim() ? { reviewModel: body.reviewModel } : {}),
        // Two chats, for a new conversation: a lead that directs and a worker that carries out (2026-10-20).
        ...(body.lead === true ? { lead: true } : {}),
        ...(typeof body.workerModel === 'string' && body.workerModel.trim() ? { workerModel: body.workerModel } : {}),
        ...(body.workerManualModel === true ? { workerManualModel: true } : {}),
        // The skill chosen for this message (2026-10-21), by its name.
        ...(typeof body.skill === 'string' && body.skill.trim() ? { skill: body.skill } : {}),
        // Kerrigan directs, for a new conversation (2026-11-12): the model of the chats she sends to, as chosen beside hers.
        ...(body.kerrigan === true ? { kerrigan: true } : {}),
        ...(typeof body.chatModel === 'string' && body.chatModel.trim() ? { chatModel: body.chatModel } : {}),
        ...(body.chatManualModel === true ? { chatManualModel: true } : {}),
        // How her messages run, as the person fixed it (2026-11-23): checked by the service; and "no skill" for this one.
        ...(body.kerriganHow && typeof body.kerriganHow === 'object' ? { kerriganHow: body.kerriganHow as never } : {}),
        ...(body.noSkill === true ? { noSkill: true } : {}),
      })
      .catch(fail);
  }

  // --- the queue of tasks (2026-10-24) -------------------------------------------------------------------

  /** The tasks prepared to run one after another, each in a new chat, and whether the queue is running. */
  @Get('queue')
  queue(): Promise<unknown> {
    return this.ops.queue().catch(fail);
  }

  /** The list as the page edits it: added, changed, moved, taken out, put back to wait. */
  @Put('queue')
  setQueue(@Body() body: { items?: unknown; seen?: unknown } = {}): Promise<unknown> {
    return this.ops.setQueue(body?.items, body?.seen).catch(fail);
  }

  @Post('queue/run')
  runQueue(): Promise<unknown> {
    return this.ops.runQueue().catch(fail);
  }

  @Post('queue/stop')
  stopQueue(): Promise<unknown> {
    return this.ops.stopQueue().catch(fail);
  }

  /** The queue's own settings (2026-10-26): how long a task may wait for the operator before it is set aside. */
  @Put('queue/settings')
  setQueueSettings(@Body() body: { parkAfterSec?: unknown } = {}): Promise<unknown> {
    return this.ops.setQueueSettings(body ?? {}).catch(fail);
  }

  /** The operator's answer to a task the queue set aside while it waited (2026-10-26); `{ stop: true }` stops it. */
  @Post('queue/items/:id/answer')
  answerParked(@Param('id') id: string, @Body() body: Record<string, unknown> = {}): Promise<unknown> {
    return this.ops.answerParked(id, body ?? {}).catch(fail);
  }

  /** Back to before a message: the folder as it was then, that message and the ones after it taken out. */
  @Post('chat/:id/rewind')
  async chatRewind(@Param('id') id: string, @Body() body: { taskId?: unknown; send?: unknown; subtask?: unknown } = {}): Promise<unknown> {
    if (typeof body?.taskId !== 'string' || !body.taskId) throw new BadRequestException('taskId is required');
    // To before one of Kerrigan's messages, or one of the lead's subtasks, inside the operator's message (2026-12-03).
    if (body.send !== undefined || body.subtask !== undefined) {
      const n = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
      const part = body.send !== undefined ? { send: n(body.send) ?? -1 } : { subtask: n(body.subtask) ?? -1 };
      const r = await this.ops.chatRewindPart(id, body.taskId, part).catch(fail);
      if (!r.ok) throw new BadRequestException(r.problem);
      return r;
    }
    const r = await this.ops.chatRewind(id, body.taskId).catch(fail);
    if (!r.ok) throw new BadRequestException(r.problem);
    return r;
  }

  // --- approvals --------------------------------------------------------------------------

  @Get('approvals')
  approvals(@Query('session') session?: string): unknown {
    return this.ops.pendingApprovals(session);
  }

  @Post('approvals/:id')
  decide(@Param('id') id: string, @Body() body: { action: 'run' | 'skip' | 'abort' | 'run-all' }): unknown {
    if (!['run', 'skip', 'abort', 'run-all'].includes(body?.action)) {
      throw new BadRequestException('action must be run, run-all, skip or abort');
    }
    // Refused as the other answers are (2026-11-18): an "ok: false" with 200 looked taken in the page.
    const result = this.ops.decide(id, body.action);
    if (!result.ok) throw new BadRequestException(result.problem);
    return result;
  }

  /** A subtask that failed for a technical reason (two chats, 2026-10-25): one of its card's choices. */
  @Post('approvals/:id/retry')
  answerRetry(@Param('id') id: string, @Body() body: { choice?: unknown }): unknown {
    const result = this.ops.answerRetry(id, typeof body?.choice === 'string' ? body.choice : '');
    if (!result.ok) throw new BadRequestException(result.problem);
    return result;
  }

  /** "Continue" (2026-11-13): the last message of a conversation, stopped before it was done, carried on from where it got to. */
  @Post('chat/:id/tasks/:taskId/continue')
  chatContinue(@Param('id') id: string, @Param('taskId') taskId: string): Promise<unknown> {
    return this.ops.chatContinue(id, taskId).catch(fail);
  }

  /** After a Stop (two chats, 2026-10-25): the stopped message carried on with one of its subtasks tried again first. */
  @Post('chat/:id/tasks/:taskId/retry-subtask')
  chatRetrySubtask(@Param('id') id: string, @Param('taskId') taskId: string, @Body() body: { n?: unknown; fresh?: unknown } = {}): Promise<unknown> {
    const n = Number(body?.n);
    if (!Number.isInteger(n) || n < 1) throw new BadRequestException('n, the subtask\'s number, is required');
    return this.ops.chatRetrySubtask(id, taskId, n, body?.fresh === true).catch(fail);
  }

  /**
   * A question of the chat or the lead: the operator's answer, as text; for one of several answers (2026-11-02), the
   * ones chosen by their place in `chosen`, with any text besides. Stopping the task is `approvals/:id` with abort.
   */
  @Post('approvals/:id/answer')
  answerQuestion(@Param('id') id: string, @Body() body: { text?: unknown; ran?: unknown; outcome?: unknown; chosen?: unknown }): unknown {
    const result = this.ops.answerQuestion(id, typeof body?.text === 'string' ? body.text : '', body?.ran === false ? false : undefined, typeof body?.outcome === 'string' ? body.outcome : undefined, body?.chosen);
    if (!result.ok) throw new BadRequestException(result.problem);
    return result;
  }

  /** A plan waiting for approval (plan mode): approve it, with a note or not; ask for another; or stop the task. */
  @Post('approvals/:id/plan')
  decidePlan(@Param('id') id: string, @Body() body: { action?: string; note?: unknown }): unknown {
    if (!['approve', 'revise', 'stop'].includes(body?.action ?? '')) throw new BadRequestException('action must be approve, revise or stop');
    const result = this.ops.decidePlan(id, body.action as 'approve', typeof body?.note === 'string' ? body.note : undefined);
    if (!result.ok) throw new BadRequestException(result.problem);
    return result;
  }

  /**
   * Is anything running? Answered from memory, so it is safe to ask from every page.
   */
  @Get('activity')
  activity(): unknown {
    return this.ops.activity();
  }

  // --- the project being worked on -----------------------------------------------------------

  /** The folder the chat works in. */
  @Get('project')
  project(): Promise<unknown> {
    return this.ops.project();
  }

  /** Stores it. A field left out is kept; an empty `rootDir` clears the default. */
  @Put('project')
  setProject(
    @Body()
    body: {
      rootDir?: string;
      name?: string;
      level2?: string;
      readOnly?: boolean;
      others?: Array<{ name: string; rootDir: string; level2?: string; readOnly?: boolean }>;
    },
  ): Promise<unknown> {
    const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    const flag = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
    const others = Array.isArray(body?.others)
      ? body.others.map((o) => ({
          name: String(o?.name ?? ''),
          rootDir: String(o?.rootDir ?? ''),
          ...(typeof o?.level2 === 'string' ? { level2: o.level2 } : {}),
          ...(typeof o?.readOnly === 'boolean' ? { readOnly: o.readOnly } : {}),
        }))
      : undefined;
    return this.ops
      .setProject({ rootDir: text(body?.rootDir), name: text(body?.name), level2: text(body?.level2), readOnly: flag(body?.readOnly), ...(others ? { others } : {}) })
      .catch(fail);
  }

  // --- skills (2026-10-21) ---------------------------------------------------------------------

  @Get('skills')
  skills(): Promise<unknown> {
    return this.ops.skills();
  }

  /** The whole list, as Settings show it: each skill's name, what it is for, its instructions and its project. */
  @Put('skills')
  setSkills(@Body() body: { skills?: unknown } = {}): Promise<unknown> {
    if (!Array.isArray(body?.skills)) throw new BadRequestException('skills must be a list');
    return this.ops.setSkills(body.skills as Array<Record<string, unknown>>).catch(fail);
  }

  // --- the model picker ---------------------------------------------------------------------

  /** The cached list. Returns null when the picker has never been read on this machine. */
  @Get('models')
  models(): Promise<unknown> {
    return this.ops.models();
  }

  /** "Sign in" from Settings: opens the bot's Edge and waits for the operator to sign in. See `OperatorService.login`. */
  @Post('login')
  login(@Body() body: { account?: string }): Promise<unknown> {
    return this.ops.login(body?.account).catch(fail);
  }

  /**
   * Re-reads the picker from the live chat. Slow on purpose: it opens the browser with the
   * bot profile, so it cannot run while a session is running.
   */
  @Post('models/refresh')
  refreshModels(): Promise<unknown> {
    return this.ops.refreshModels().catch(fail);
  }

  /** The model a new conversation starts on. An empty name means "leave the chat alone". */
  @Put('models/default')
  setDefaultModel(@Body() body: { model?: string }): Promise<unknown> {
    return this.ops.setDefaultModel(body?.model ?? '').catch(fail);
  }

  /** The model the lead of two chats starts on (2026-10-23). An empty name leaves its chat on whatever it is. */
  @Put('models/lead-default')
  setDefaultLeadModel(@Body() body: { model?: string }): Promise<unknown> {
    return this.ops.setDefaultLeadModel(body?.model ?? '').catch(fail);
  }

  /** The model Kerrigan's conversation starts on (2026-11-13). An empty name: the lead's, else the worker's. */
  @Put('models/kerrigan-default')
  setDefaultKerriganModel(@Body() body: { model?: string }): Promise<unknown> {
    return this.ops.setDefaultKerriganModel(body?.model ?? '').catch(fail);
  }

  /** The model of the independent review. An empty name means "the session's own". */
  @Put('models/review-default')
  setDefaultReviewModel(@Body() body: { model?: string }): Promise<unknown> {
    return this.ops.setDefaultReviewModel(body?.model ?? '').catch(fail);
  }

  // --- helpers for the UI -----------------------------------------------------------------

  /**
   * Opens the machine's own folder dialog. A POST because it has a visible effect: a window
   * appears on the operator's desktop and waits for them.
   */
  @Post('browse-folder')
  browseFolder(@Body() body: { start?: string }): Promise<unknown> {
    return this.ops.browseFolder(body?.start);
  }

  /** "Open a folder": the folder becomes the project, with its own name, level 2 and "for reference only" (2026-11-19). */
  @Post('workspace/open')
  openProjectFolder(@Body() body: { dir?: unknown } = {}): Promise<unknown> {
    if (typeof body?.dir !== 'string' || !body.dir.trim()) throw new BadRequestException('dir is required');
    return this.ops.openProjectFolder(body.dir).catch(fail);
  }
}
