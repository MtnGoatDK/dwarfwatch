'use strict';
// A stand-in for `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool
// stdio`, for the tests: it speaks the same protocol (as seen from the real CLI) without calling any model.
// Each message asks to use the Write tool; an answer ends the turn; an interrupt stops it. Everything it
// gets is appended to FAKE_CLAUDE_LOG, with its arguments first.
const fs = require('fs');

const log = (o) => { if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(o) + '\n'); };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
log({ args: process.argv.slice(2) });

let next = 0, started = false, buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    log(m);
    if (m.type === 'user') {
      if (!started) { started = true; out({ type: 'system', subtype: 'init', session_id: 'fake' }); }
      out({ type: 'control_request', request_id: 'r-' + ++next, request: {
        subtype: 'can_use_tool', tool_name: 'Write', display_name: 'Write', description: 'a.txt',
        input: { file_path: 'a.txt', content: 'hi' },
        permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
        tool_use_id: 'toolu_' + next,
      } });
    } else if (m.type === 'control_response') {
      out({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'interrupt') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      out({ type: 'result', subtype: 'error_during_execution', is_error: true });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
