const { seed } = require("../../cmd/dashboard/db/demo");
const { start, stop } = require("../../cmd/dashboard/server");
(async () => {
  const db = await seed(Number(process.argv[2]));
  const listener = await start({ database: db, port: Number(process.argv[3]) });
  console.log("SERVING");
  process.on("SIGTERM", async () => {
    await stop();
    process.exit(0);
  });
})();
