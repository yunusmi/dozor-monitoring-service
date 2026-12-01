// Test code: proves that the harness notices a process that dies or that never returns to its event loop.
if (process.argv[2] === 'throw') {
  setTimeout(() => {
    throw new Error('on purpose');
  }, 10);
} else {
  let turns = 0;
  while (process.argv.length > 0) turns += 1;
  process.stdout.write(String(turns));
}
