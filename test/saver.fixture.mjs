// Child process for concurrency.test.mjs: saves `count` notes to one persona as fast as it can.
import { LocalPersonaStore } from "../src/store.mjs";

const [dir, name, count] = process.argv.slice(2);
const store = new LocalPersonaStore(dir);
store.ensureStarterPersonas();
process.send("ready");
process.once("message", () => {
  for (let i = 0; i < Number(count); i++) store.saveNote("personal", { text: `Note ${name} ${i}`, key: `${name}-${i}` });
  process.disconnect();
});
