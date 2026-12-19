// Imported first by the web tests: the test process is big and its machine has no service limit, so give the picture memory budget room.
process.env.AVATAR_MEMORY_MB ??= '16384';
