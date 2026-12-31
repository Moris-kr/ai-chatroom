// A stand-in for a member CLI, used by test/integration.test.mjs through the generic adapter.
// It reads the turn it is given on stdin and answers the way a member must (one JSON action).
// The reply mentions the last chat line it was shown, so the test can tell that the room's
// history really reached the member.

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const lines = input.split('\n').filter((l) => /^#\d+ \d\d:\d\d:\d\d /.test(l));
  const last = lines[lines.length - 1] || '(no history)';
  const id = (last.match(/^#(\d+)/) || [])[1] || '?';
  const who = (last.match(/^#\d+ \d\d:\d\d:\d\d (.+?): /) || [])[1] || '?';
  let text = '';
  for (let i = 0; i < 8; i++) text += String.fromCharCode(0xac00 + (input.length * 31 + i * 7) % 11172);
  console.log(JSON.stringify({ action: 'say', messages: [`FAKE-REPLY seen=#${id} by=${who} promptChars=${input.length} sample=${text}`] }));
});
