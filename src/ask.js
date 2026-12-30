// Questions to the person at the computer, in a window of the system's own, outside the browser and
// the chat. In a terminal (dummypass add) they are asked there instead.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const run = (file, args, env = {}) => new Promise((resolve) =>
  execFile(file, args, { timeout: 5 * 60_000, env: { ...process.env, ...env } }, (e, out) => resolve({ code: e ? e.code ?? 1 : 0, killed: e?.killed, out: out.replace(/\r?\n$/, '') })));
const onPath = (name) => (process.env.PATH ?? '').split(path.delimiter).some((d) => fs.existsSync(path.join(d, name)));

export class NoWindow extends Error {}

/** Ask for the passphrase. Returns the text, or null when the person closed the window. */
export async function askPassphrase(message) {
  if (process.platform === 'darwin') {
    const script = 'on run argv\ntell application "System Events" to activate\nset r to display dialog (item 1 of argv) with title "Dummypass" default answer "" with hidden answer buttons {"Don\'t allow", "Allow"} default button "Allow" cancel button "Don\'t allow"\nreturn text returned of r\nend run';
    const r = await run('osascript', ['-e', script, message]);
    return r.code ? null : r.out;
  }
  if (process.platform === 'win32') {
    const ps = `Add-Type -AssemblyName System.Windows.Forms;$f=New-Object Windows.Forms.Form -Property @{Text='Dummypass';Width=460;Height=230;TopMost=$true;StartPosition='CenterScreen';FormBorderStyle='FixedDialog'};
$l=New-Object Windows.Forms.Label -Property @{Text=$env:DP_TEXT;Left=16;Top=14;Width=410;Height=90};$t=New-Object Windows.Forms.TextBox -Property @{Left=16;Top=110;Width=410;UseSystemPasswordChar=$true};
$o=New-Object Windows.Forms.Button -Property @{Text='Allow';Left=340;Top=145;DialogResult='OK'};$c=New-Object Windows.Forms.Button -Property @{Text="Don't allow";Left=240;Top=145;Width=90;DialogResult='Cancel'};
$f.Controls.AddRange(@($l,$t,$o,$c));$f.AcceptButton=$o;$f.CancelButton=$c;[Console]::OutputEncoding=[Text.Encoding]::UTF8;if($f.ShowDialog() -eq 'OK'){[Console]::Write($t.Text)}else{exit 1}`;
    const r = await run('powershell', ['-NoProfile', '-Command', ps], { DP_TEXT: message });
    return r.code ? null : r.out;
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new NoWindow();
  const r = onPath('kdialog') ? await run('kdialog', ['--title', 'Dummypass', '--password', message])
    : onPath('zenity') ? await run('zenity', ['--entry', '--hide-text', '--title', 'Dummypass', '--text', message.replaceAll('&', '&amp;').replaceAll('<', '&lt;'), '--ok-label', 'Allow', '--cancel-label', "Don't allow"])
      : null;
  if (!r) throw new NoWindow();
  return r.code ? null : r.out;
}

/** Ask for a yes. */
export async function askYes(message) {
  if (process.platform === 'darwin') {
    const script = 'on run argv\ntell application "System Events" to activate\ndisplay dialog (item 1 of argv) with title "Dummypass" buttons {"Don\'t allow", "Allow"} default button "Don\'t allow" cancel button "Don\'t allow"\nend run';
    return (await run('osascript', ['-e', script, message])).code === 0;
  }
  if (process.platform === 'win32') {
    const ps = "Add-Type -AssemblyName System.Windows.Forms;$o=New-Object Windows.Forms.Form -Property @{TopMost=$true};if([Windows.Forms.MessageBox]::Show($o,$env:DP_TEXT,'Dummypass','YesNo','Question','Button2') -ne 'Yes'){exit 1}";
    return (await run('powershell', ['-NoProfile', '-Command', ps], { DP_TEXT: message })).code === 0;
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new NoWindow();
  // Enter must not mean yes: the window may appear while the person is typing somewhere else.
  if (onPath('zenity')) return (await run('zenity', ['--question', '--title', 'Dummypass', '--text', message.replaceAll('&', '&amp;').replaceAll('<', '&lt;'), '--ok-label', 'Allow', '--cancel-label', "Don't allow", '--default-cancel'])).code === 0;
  if (onPath('kdialog')) return (await run('kdialog', ['--title', 'Dummypass', '--menu', message, 'no', "Don't allow", 'yes', 'Allow'])).out === 'yes';
  throw new NoWindow();
}

/** A line typed in the terminal; hidden for secrets. */
export function askLine(question, { hidden = false } = {}) {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) throw new Error('This needs a terminal, so that what you type stays between you and Dummypass.');
  stderr.write(question);
  return new Promise((resolve, reject) => {
    let text = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const done = (f, v) => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stderr.write('\n'); f(v); };
    const onData = (d) => {
      for (const c of d) {
        if (c === '\r' || c === '\n') return done(resolve, text);
        if (c === '\u0003' || c === '\u0004') return done(reject, new Error('Stopped.'));
        if (c === '\u007f' || c === '\b') { if (text && !hidden) stderr.write('\b \b'); text = [...text].slice(0, -1).join(''); }
        else if (c === '\u0015') { if (!hidden) stderr.write('\b \b'.repeat([...text].length)); text = ''; }
        else if (c >= ' ') { text += c; if (!hidden) stderr.write(c); }
      }
    };
    stdin.on('data', onData);
  });
}
