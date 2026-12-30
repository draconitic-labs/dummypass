# Dummypass

Your AI agent signs in to websites with your logins and never sees the passwords.

```
npm install -g --allow-git=all github:draconitic-labs/dummypass#v0.1.0
claude mcp add browser -- dummypass npx -y @playwright/mcp@latest
```

The second line puts it in front of the browser tool your agent uses. For Chrome DevTools MCP, end it with `npx -y chrome-devtools-mcp@latest` instead. In any other agent, add `dummypass` in front of the browser tool's command.

It needs Node 22 or newer, git, and Chrome, Chromium, Edge or Brave. It isn't on npm yet, so install it only from this repository.

The tests pass on Linux and Windows. They haven't run on a Mac yet, and the passphrase window has only been tried on Linux.

Save a login:

```
dummypass add https://github.com/login
```

The agent now has two more tools. `list_logins` gives it the names of the logins and the sites they are for. `sign_in` uses one. The first time in a session, a window asks you for your passphrase, naming the agent, the site and the account.

## What it does

`sign_in` types a random dummy into the password field. When the page sends the form, Dummypass swaps in the real password as the request leaves the browser. If the reply contains the password, it is swapped back.

So the page, its scripts, the agent, its screenshots and its logs all have only the dummy. `dummypass demo` shows this on a page that tries to steal the password.

- **It only sends the password to the site it belongs to.** Not to a page that looks the same, not to a form or a redirect that points elsewhere, and not into another site's frame.
- **It learns which address and which field the password goes to**, when you add the login if it can and at the first sign-in if not. After that it goes there or nowhere.
- **It fills in one-time codes** if you give it the setup key.
- **It asks before each use**, unless you add the login with `--no-ask`.
- **It can take passwords from the manager you have**: `--password-from "op read op://Private/GitHub/password"`, or any other command that prints one.
- **It keeps a record** of which agent used which login, where and when: `dummypass log`.

Logins are kept in `~/.dummypass`, encrypted with your passphrase. Nothing is sent anywhere but the site you sign in to.

To run it unattended, with test accounts: add them with `--no-ask` and set `DUMMYPASS_PASSPHRASE`. Without a screen it runs Chrome headless.

## What it can't protect against

No outside security person has reviewed Dummypass yet.

- **What the agent does once it is signed in.** It can read your mail in a mail account, and it can copy the session cookie. Give it accounts whose contents it may see.
- **An agent that can run commands as you.** Dummypass keeps passwords out of the browser and the conversation. A program running under your user account could replace Dummypass, watch your keyboard or imitate the passphrase window. If the agent has a shell and you don't trust it, run it in a container or as another user.
- **A site that gives the password away itself**, by printing it on a later page or storing it where the agent can look. Dummypass takes it out of the reply to the sign-in, and out of everything the browser tool reports for the rest of the session, but not if the page has disguised it first.
- **The first sign-in, where the address couldn't be learned beforehand.** This is mostly sites that ask for the username on a page of its own. An agent that rewrites the page at that moment could have the password sent to another address on the same site.
- **Short or common passwords.** They can't be told apart from ordinary words, so they aren't taken out of what a site prints. `add` warns you.
- **One-time codes.** They are typed as they are. The agent could see one, but not use it again.
- **Sites on `http://localhost`.** Their traffic isn't encrypted, so other programs on the computer could read it.

## Where it doesn't work

- **Sites that scramble the password in the page before sending it.** LinkedIn is one. Dummypass notices, says so and sends nothing real. `dummypass check <address>` tells you about a site beforehand, without sending it anything.
- **Passkeys, CAPTCHAs, and codes sent by text or email.** The agent is told to ask you.
- **Browser tools that only start a browser of their own.** The tool has to be able to connect to a running one. For a tool other than the two above, write `{cdp}` where its address belongs: `dummypass my-tool --connect {cdp}`.

## Security problems

Please report them privately, under Security on this repository.

[Apache 2.0](LICENSE)
