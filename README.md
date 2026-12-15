<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ivan-markov-666/copilot-operator/main/docs/brand/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/ivan-markov-666/copilot-operator/main/docs/brand/logo-light.svg" alt="copilot-operator" width="240">
  </picture>
</p>

# copilot-operator

A Windows program that lets Microsoft 365 Copilot work on a project on your machine.

You open a project folder and write what you want done. Copilot answers with PowerShell commands, the program runs them in
that folder and sends back what they printed, and the two go on until Copilot says the work is done and sums it up. By
default you approve every command before it runs.

It drives the ordinary Copilot web page in its own Microsoft Edge window, signed in as you. It needs no API licence and no
administrator rights, and nothing is installed on the machine beyond the npm package.

> **Status: in use.** Copilot's page changes without notice. When the program cannot find a part of it, it says which, and
> Settings let you correct it without waiting for a new version (see
> [When Copilot's page changes](#when-copilots-page-changes)).

## How it works

1. Your message goes to Copilot, after a base prompt that tells it how to work here: commands only, in a fixed JSON form.
2. Copilot replies with commands. The program checks them against its rules and shows each on a card.
3. The ones you approve run in PowerShell, in the project folder.
4. What they printed goes back to Copilot as a text file, with anything that looks like a password or a key taken out.
5. This repeats until Copilot says it is **done**, with a summary, or **blocked**, with what it tried and what it needs.
6. With "Review" on (it is, unless you untick it), a second conversation checks the work and sends back what it finds.

Copilot sees the project only through the commands it asks for. Your files are not uploaded, but what a command prints is:
the text of a file it reads goes into the chat, and stays in your organisation's Microsoft 365.

## What you need

- Windows 10 or 11
- Node.js 20 or newer
- Git and PowerShell
- Microsoft Edge
- A work or school account with Microsoft 365 Copilot

## Install and start

In the project's folder:

```bash
npm install --save-dev copilot-operator
npx cop login --account you@company.com
npx cop start --open
```

`cop login` opens Edge for you to sign in to Copilot. It is needed once; the program never sees or types your password.
`cop start --open` starts the program and opens it at http://127.0.0.1:4000/. Use `--port 4100` for another port, and Ctrl+C
to stop it.

To leave the project's `package.json` alone, install it for your user instead. Then the program is also outside the
folders its commands may write in:

```bash
npm install --global copilot-operator
cop login --account you@company.com
cop start --open
```

`cop doctor` checks the machine. On a fresh install it reports the missing isolation as a problem; approving each command
works all the same.

## Your first task

1. Press **Open a folder** and choose the project. A git repository with at least one commit is best: without one, you
   cannot go back to before a message.
2. Write what you want in the chat on the right, and press **Send**. Say what should be true when it is done, where in the
   project, how to check it, and what to leave alone.
3. On **Choose the model for this run**, choose the model in the Copilot window and press **Ready — continue**.
4. Each command comes on a card, **Run this command?** Press **Run** or **Skip**.
5. When it ends, read the summary and open **See the changes**.
6. Write the next message to build on it, press **Go back to before this message** to undo it, or **New chat** to start on
   something else.

With "Review" on, the model card comes a second time, for the review. To have the program choose the models itself: in
Settings press **Read the list from Copilot**, choose a model in each section, and untick **Choose the model by hand at the
start of each run**.

## What else it does

**In the chat**

- **Plan mode**: Copilot first looks around, changing nothing, and proposes a plan. Nothing changes until you approve it.
- **Two chats**: for a bigger task, a lead plans and judges while a worker runs the commands, one subtask at a time.
- **Kerrigan directs**: a third conversation writes the messages to the chats, answers their questions and judges the
  results, so a task needs you as little as possible.
- **Skills**: your instructions for a kind of task that comes back, such as a new test or a migration. Start a message with
  `/its-name`.
- **Add to it** sends Copilot a note while it works. **Pause** and **Stop** hold or end the work, and **Continue** carries on a
  stopped message from where it got to.
- **Run this yourself**: a script Copilot wrote as part of the work is handed to you to read and run. You paste back what it
  printed. Settings can let the bot run such scripts.

**Around the chat**

- **The project beside it**, as in VS Code: files, editor, search (Ctrl+P, Ctrl+Shift+F), Markdown preview.
- **Git**: the chat may commit, switch branches and merge when you ask, never push. You commit and push yourself in the Git
  view, and **⎇ New branch from main** starts a task on the latest code.
- **Queue**: tasks written in advance that run one after another, each in its own chat. One that needs you is set aside, and
  the next one starts.
- **Reference projects**: a project marked **For reference only** can be read, and any change to it is put back.
- **Nine languages**: English, Bulgarian, German, Spanish, French, Portuguese, Japanese, Korean and Arabic.

**Ask Kerrigan.** The **Kerrigan** button on the first screen saves a file that describes the whole program. Attach it to
Copilot, ChatGPT or another chat, and ask how something works or have it help you write a task. Save it again after an
update.

## Fewer questions

By default every command waits for you. To change that, in Settings → Execution:

1. Answer **Where the bot runs**. Running without asking is refused until you do: name the isolation you have arranged, or
   choose **This account — I accept unattended runs without isolation**.
2. Set **How commands run** to run without asking, with or without the scripts the bot wrote.

Some things still wait for you: a download, a command that uses your access to a platform such as Azure or GitHub, a
password Git asks for, and a model chosen by hand. Most of these have a setting of their own.

A task stops after 60 messages to Copilot or 240 minutes of work, and is carried on by itself up to 3 times. Both limits are
in Settings.

## Safety

The program runs commands written by a language model on your machine. What stands between the two:

- **You**: every command is shown before it runs, unless you choose otherwise.
- **The project's folder**: a command that names a path outside it and your other projects in Settings is refused, for
  reading too.
- **Refused always**: pushing, rewriting git history, disguised or encoded commands, fetching code and running it in one
  line, scheduled tasks, services and the registry.
- **Refused by default**: deleting a folder with everything in it, programs that are not on your list, and running scripts
  the bot wrote.
- **This machine only**: the interface listens on `127.0.0.1` and asks for a key that only your browser is given.

These rules read what a command says. They cannot see what a program does once it runs: a build or a test suite can touch
anything your account can. For real isolation, run the bot in a separate low-privilege Windows account, in Windows Sandbox or
in a virtual machine.

[`docs/security.md`](docs/security.md) has the full rules, what to set up and approve before a company uses it, and the
administrator's lock file.

## When Copilot's page changes

The program finds the box, Send, the answers and the model menu on Copilot's page by locators (CSS or XPath). When one
finds nothing, a notice names it.

1. Update first: a new version may already have the new locators. Your own locators in Settings stay in force after an update,
   so empty the field to go back to the program's.
2. Otherwise press **Download the file for a chatbot** on the notice and attach the file to any chatbot. It answers with the new
   locator.
3. Press **Fix in Settings**, paste it in the red field, and save.

**Check the locators** in Settings looks for the chat's locators on the page. **Read the list from Copilot** tries the model
menu's.

## Commands

| Command | What it does |
|---|---|
| `cop start [--port N] [--open]` | starts the program |
| `cop login [--account you@company.com] [--fresh]` | signs in to Copilot; `--fresh` starts with a clean Edge profile |
| `cop logout` | signs the bot's Edge profile out |
| `cop doctor` | checks Node, Git, PowerShell, Edge, the settings and the isolation |
| `cop models` | reads the models your Copilot offers |

`cop --help` lists the rest. With the package installed in a project, write `npx cop …`.

## Update

```bash
npm update copilot-operator                      # installed in a project
npm install --global copilot-operator@latest     # installed for your user
```

Then start it again. Your settings and conversations stay.

## Where it keeps things, and removing it

Nothing runs at start-up, and there is no service or scheduled task. Settings, conversations, logs and the Edge profile are in
`%LOCALAPPDATA%\copilot-operator`, not in your project. **System** shows the folder, can move it (**Change…**), and saves all of it
but the key and the sign-in as one file (**Export (.zip)**).

To remove it:

1. Run `cop logout`.
2. Uninstall the package with `npm uninstall copilot-operator` (`--global` if you installed it for your user).
3. Delete `%LOCALAPPDATA%\copilot-operator`.

What stays elsewhere: the conversations and uploaded reports, in your Copilot history and OneDrive; and in the git repositories
it worked in, its snapshots under `refs/copilot-operator/` and any `cop/saved/…` branches it made when you put changes aside.

## For developers

[`docs/development.md`](docs/development.md) covers running it from a clone, the checks, how it is put together and
releasing.

## Licence

MIT. See [`LICENSE`](LICENSE).
