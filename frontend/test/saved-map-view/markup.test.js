import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const markupUrl = new URL("../../index.html", import.meta.url);

test("saved map controls expose share, reset, undo, and open dialog", async () => {
  const markup = await readFile(markupUrl, "utf8");

  const footer = markup.match(/<footer class="panel-footer">([\s\S]*?)<\/footer>/)[1];
  const notice = footer.match(/<p id="reset-drawing-notice"[^>]*>([\s\S]*?)<\/p>/)[1];
  assert.match(notice, /Undo reset<\/strong> before you add a layer or leave this page/);
  assert.doesNotMatch(notice, /leaving this page deletes/);
  assert.doesNotMatch(markup, /id="(?:map-options|undo-reset-map-view|copy-map-link)"/);
  assert.match(footer, /id="reset-map-view"[^>]*>.*?Reset map.*?Undo reset.*?<\/button>/s);
  assert.match(footer, /id="open-publish-map"[^>]*aria-haspopup="dialog"[^>]*>.*?Publish map\s*<\/button>/s);
  assert.deepEqual([...footer.matchAll(/<button\s+id="([^"]+)"/g)].map(match => match[1]),
    ["open-publish-map", "reset-map-view", "toggle-operational-status"]);
  assert.doesNotMatch(markup, /id="(?:save|open)-map-view"/);
  assert.doesNotMatch(markup, /id="open-map-view-file"/);
  assert.match(markup, /<dialog[^>]*id="saved-map-view-dialog"/s);
  assert.match(markup, /id="saved-map-view-dialog-url"[^>]*readonly[^>]*hidden/s);
  assert.match(markup, /id="show-unavailable-map-layers"[^>]*title="Review unavailable saved layers"[^>]*hidden/s);
  assert.doesNotMatch(markup, /id="confirm-open-map-view"/);
});

test("map publishers can tell who gets dataset access and which link to share", async () => {
  const markup = await readFile(markupUrl, "utf8");
  const controls = markup.split('id="visitor-control-options"')[1].split("</template>")[0];
  assert.match(controls, /Raster statistics.*Vector layer statistics.*View runs/s);
  assert.match(controls, /Workspace panels.*AskEO.*key/s);
  const publish = markup.split('id="publish-map-form"')[1].split("</form>")[0];
  const destination = markup.split('id="publish-destination-form"')[1]?.split("</form>")[0] ?? "";
  assert.match(destination, /Publish a new map/);
  assert.match(destination, /Replace an existing map/);
  assert.match(destination, /Private edit link\s*<input id="publish-destination-link" type="password"[^>]*autocomplete="off"/);
  assert.match(publish, /personal drawing.*creating browser|browser.*created.*personal drawing/i);
  assert.match(publish, /collaborative.*join.*own polygons/i);
  const consent = markup.match(/<input name="confirmed" type="checkbox">\s*([^<]+)/)?.[1];
  assert.equal(consent, "I have permission to share the listed datasets with anyone who has the map link and password.");
  assert.match(markup, /<ul id="shared-map-blocker-reasons">/);
  assert.match(markup, /<label for="shared-map-access-key">Access key<\/label>/);
  assert.match(markup, /<textarea id="shared-map-access-key"[^>]*autocomplete="off"[^>]*spellcheck="false"/);
  assert.match(markup, /<button type="button" data-use-key>Use key<\/button>/);
  assert.match(markup, /aria-describedby="shared-map-blocker-reasons">Publish map<\/button>/);
  assert.match(markup, /<label>Shared map link<input id="publish-map-url"/);
  assert.match(markup, /<label>Private edit link<input id="publish-map-edit-link"/);
  assert.match(markup, /id="publish-map-edit-help">[^<]*edit or delete this map/);
  assert.match(markup, /id="published-map-delete"[^>]*type="button"[^>]*hidden/);
});
