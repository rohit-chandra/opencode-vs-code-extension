/* eslint-disable @typescript-eslint/no-require-imports, no-undef */
// A stand-in for OpenHub Voice 0.1.0 in the integration tests: it registers `openhubVoice.status`
// only once it has started, and it starts only when that command runs. VS Code does not list the
// command before that, which is why OpenHub must look for the add-on by running it.
const vscode = require('vscode');

exports.activate = (context) => {
  context.subscriptions.push(
    vscode.commands.registerCommand('openhubVoice.status', () => ({
      ok: true,
      version: '0.1.0-fixture',
      platform: process.platform,
      arch: process.arch,
      supported: false,
      mic: 'ok',
      models: [],
    })),
  );
};
