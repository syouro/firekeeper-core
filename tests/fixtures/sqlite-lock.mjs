import Database from "better-sqlite3";

const db = new Database(process.argv[2], { fileMustExist: true });
db.exec("BEGIN IMMEDIATE; INSERT INTO agent_meta VALUES ('lock-test', 'released')");
process.once("message", () => {
  setTimeout(() => {
    db.exec("COMMIT");
    db.close();
  }, 350);
});
process.send("locked");
