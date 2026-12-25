// Writes empty catalog files where the generated ones are missing, so the staging copy
// (wrangler.staging.jsonc) builds without typst or tokens. Its plugin and community lists are
// empty. The live site never uses this: deploy.yml runs the real sync scripts.
import fs from 'node:fs';

const empty = {
  plugins: { plugins: [], community: [], terminalPlugins: [] },
  community: {"synced": null, "accounts": []},
  cloudtak: {"synced": "", "plugins": [], "etls": []},
};
for (const [name, data] of Object.entries(empty)) {
  const file = new URL(`../src/data/${name}.json`, import.meta.url);
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(data));
}
