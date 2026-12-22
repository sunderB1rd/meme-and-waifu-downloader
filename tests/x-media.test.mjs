import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../inject.js", import.meta.url), "utf8");
const media = [
  { type: "photo", media_url_https: "https://pbs.twimg.com/media/new.png" },
  {
    type: "video",
    video_info: { variants: [
      { content_type: "application/x-mpegURL", url: "https://video.twimg.com/master.m3u8" },
      { content_type: "video/mp4", url: "https://video.twimg.com/low.mp4", bitrate: 100 },
      { content_type: "video/mp4", url: "https://video.twimg.com/high.mp4", bitrate: 200 },
    ] },
  },
  {
    type: "animated_gif",
    video_info: { variants: [{ content_type: "video/mp4", url: "https://video.twimg.com/animation.mp4" }] },
  },
];

function runHook(payload, readyState = "complete", statusHtml = "") {
  const messages = [];
  const requests = [];
  const events = new Map();
  const window = {
    location: { pathname: "/main/status/10" },
    fetch: async (url, options) => {
      if (url === window.location.pathname) {
        requests.push({ url, options });
        return { ok: true, text: async () => statusHtml };
      }
      return { clone: () => ({ json: async () => payload }) };
    },
    addEventListener: (type, handler) => events.set(type, handler),
    postMessage: (message) => messages.push(message),
  };
  let notifyMutation;
  let stopped = false;
  runInNewContext(script, {
    window,
    Promise,
    XMLHttpRequest: class {},
    document: {
      readyState,
      addEventListener: (type, handler) => events.set(type, handler),
    },
    MutationObserver: class {
      constructor(handler) { notifyMutation = handler; }
      observe() {}
      disconnect() { stopped = true; }
    },
  });
  return { window, messages, requests, events, notifyMutation, stopped: () => stopped };
}

function relayStatusScript(photo = media[0]) {
  const payload = {
    data: {
      tweetResult: {
        result: {
          rest_id: "10",
          media_entities2: [media[1]],
          quoted_tweet_results: { result: { rest_id: "11", media_entities2: [photo] } },
        },
      },
    },
  };
  const value = JSON.stringify(JSON.stringify(payload)).replace("high.mp4", "high\\x2emp4");
  return `$R[13].next({kind:1,requestId:7,key:"TweetDetail",value:${value}});document.currentScript.remove();`;
}

test("перехватывает медиа из старого и нового GraphQL X", async () => {
  const payload = {
    old: {
      rest_id: "1",
      legacy: { extended_entities: { media: [{ type: "photo", media_url_https: "https://pbs.twimg.com/media/old.png" }] } },
    },
    recent: {
      rest_id: "2",
      details: { created_at_ms: "1793820210000" },
      core: { user_results: { result: { core: { screen_name: "author" } } } },
      media_entities2: media,
    },
  };
  const { window, messages } = runHook(payload);
  await window.fetch("https://api.x.com/graphql/query/Timeline");
  await new Promise(setImmediate);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data["1"].photos[0].url, "https://pbs.twimg.com/media/old?format=png&name=orig");
  const recent = messages[0].data["2"];
  assert.equal(recent.screenName, "author");
  assert.equal(recent.createdAt, 1793820210000);
  assert.equal(recent.photos[0].url, "https://pbs.twimg.com/media/new?format=png&name=orig");
  assert.equal(recent.videos[0], "https://video.twimg.com/high.mp4");
  assert.equal(recent.gifs[0], "https://video.twimg.com/animation.mp4");
});

test("связывает цитату с внешним постом и сохраняет медиа под своим id", async () => {
  const { window, messages } = runHook([
    {
      rest_id: "10",
      quoted_status_result: {
        result: {
          __typename: "TweetWithVisibilityResults",
          tweet: { rest_id: "11", media_entities2: [media[1]] },
        },
      },
    },
    {
      rest_id: "20",
      quoted_tweet_results: { result: { rest_id: "21", media_entities2: [media[0]] } },
      media_entities2: [media[1]],
    },
    { rest_id: "20", legacy: { quoted_status_id_str: "21" } },
    { rest_id: "30", legacy: { quoted_status_id_str: "21" } },
    { rest_id: "40", quotedPostResults: { result: { rest_id: "21" } } },
  ]);
  await window.fetch("https://api.x.com/graphql/query/Timeline");
  await new Promise(setImmediate);
  const data = messages[0].data;
  assert.equal(data["10"].quoteId, "11");
  assert.equal(data["10"].videos.length, 0);
  assert.equal(data["11"].videos[0], "https://video.twimg.com/high.mp4");
  assert.equal(data["20"].quoteId, "21");
  assert.equal(data["20"].videos[0], "https://video.twimg.com/high.mp4");
  assert.equal(data["20"].photos.length, 0);
  assert.equal(data["21"].photos[0].url, "https://pbs.twimg.com/media/new?format=png&name=orig");
  assert.equal(data["30"].quoteId, "21");
  assert.equal(data["40"].quoteId, "21");
});

test("находит mp4 основного поста в другом представлении медиа", async () => {
  const { window, messages } = runHook([
    {
      rest_id: "10",
      media_entities2: [],
      legacy: { extended_entities: { media: [{
        type: "video",
        video_info: { variants: [media[1].video_info.variants[0]] },
        media_results: { result: { stream_management: { variants: media[1].video_info.variants.slice(1) } } },
      }] } },
      quoted_tweet_results: { result: { rest_id: "11", media_entities2: [media[0]] } },
    },
    { rest_id: "10", media_entities2: [{ type: "photo", media_url_https: "https://pbs.twimg.com/media/own.jpg" }] },
    {
      rest_id: "12",
      media_entities2: [media[0]],
      legacy: { extended_entities: { media: [media[1]] } },
    },
  ]);
  await window.fetch("https://api.x.com/graphql/query/Timeline");
  await new Promise(setImmediate);
  const data = messages[0].data;
  assert.equal(data["10"].videos[0], "https://video.twimg.com/high.mp4");
  assert.equal(data["10"].photos[0].url, "https://pbs.twimg.com/media/own?format=jpg&name=orig");
  assert.equal(data["10"].quoteId, "11");
  assert.equal(data["11"].videos.length, 0);
  assert.equal(data["12"].videos[0], "https://video.twimg.com/high.mp4");
});

test("отдельные кнопки поста и вложенного article в ленте и при холодной загрузке", async () => {
  const content = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  const init = content.indexOf("  const observer = new MutationObserver(requestScan);");
  assert.ok(init > 0);

  const main = { localName: "article", parentElement: { closest: () => null }, closest: () => null };
  const frame = {
    localName: "div",
    parentElement: { closest: () => main },
    closest: (selector) => selector === "article" ? main : null,
    matches: (selector) => selector.includes("embedded-tweet-frame"),
    getAttribute: (name) => name === "data-href" ? "/gallery/status/11" : null,
  };
  const nested = { localName: "article", parentElement: frame, closest: () => frame };
  const link = (href) => ({
    closest: (selector) => selector === "article" ? main : null,
    getAttribute: (name) => ({ href, "aria-hidden": "true" })[name],
    matches: () => false,
    querySelector: () => null,
  });
  const quoteLink = link("/gallery/status/11");
  const mainLink = link("/author/status/10");
  const player = {
    localName: "video",
    closest: () => main,
    currentSrc: "https://video.twimg.com/main.mp4",
  };
  const image = {
    closest: () => nested,
    currentSrc: "https://pbs.twimg.com/media/gallery?format=jpg",
  };
  const actionBar = { closest: () => main };
  let mainHasPermalink = true;
  frame.contains = (node) => [frame, nested, quoteLink, image].includes(node);
  frame.querySelector = (selector) => selector === "article" ? nested : null;
  frame.querySelectorAll = (selector) => selector.includes("pbs.twimg.com/media/") ? [image] : [];
  main.querySelectorAll = (selector) => {
    if (selector.includes("embedded-tweet-frame")) return [frame, nested];
    if (selector.includes('div[role="link"]')) return [frame, quoteLink, mainLink];
    if (selector === 'a[href*="/status/"]') return mainHasPermalink ? [quoteLink, mainLink] : [quoteLink];
    if (selector.includes("tweet_video_thumb")) return [player];
    if (selector.startsWith("video:not")) return [player];
    if (selector.startsWith("img")) return [image];
    if (selector === '[role="group"]') return [actionBar];
    return [];
  };
  nested.querySelectorAll = () => [];

  function prepareScan(pathname, cachedVideo, laterPhoto = false) {
    const buttons = [];
    const requests = [];
    let receiveMessage;
    const window = {
      addEventListener: (_, listener) => { receiveMessage = listener; },
      postMessage: (message) => requests.push(message),
    };
    const scanTweets = runInNewContext(content.slice(0, init) + `
      addPhotoButtons = () => {};
      placeDownloadButton = (article, target, actionBar, id, info, quote = false) => {
        if (target && info && mediaCount(info)) {
          buttons.push(JSON.stringify({ quote, id, videos: info.videos, photos: info.photos }));
        }
      };
      setMedia("11", { photos: [{ url: "https://pbs.twimg.com/media/gallery?format=jpg&name=orig", ext: "jpg" }], videos: [], gifs: [] });
      if (cachedVideo) {
        setMedia("10", { photos: [], videos: [cachedVideo], gifs: [] });
      }
      if (laterPhoto) {
        setMedia("10", { photos: [{ url: "https://pbs.twimg.com/media/own?format=jpg&name=orig", ext: "jpg" }], videos: [], gifs: [], quoteId: "11" });
      }
      pageScriptReady = true;
      return scanTweets;
    })();`, {
      buttons, cachedVideo, laterPhoto,
      browser: { storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } } },
      XVDShared: { DEFAULT_SETTINGS: {}, baseMediaKey: (url) => new URL(url).pathname },
      window,
      requestAnimationFrame: () => {},
      document: { addEventListener() {}, querySelectorAll: () => [main, nested] },
      location: { origin: "https://x.com", pathname }, URL, URLSearchParams,
    });
    const scan = () => {
      scanTweets();
      return buttons.splice(0).map((button) => JSON.parse(button));
    };
    return { scan, requests, receive: (data) => receiveMessage({ source: window, data }) };
  }

  const mainButton = { quote: false, id: "10", videos: ["https://video.twimg.com/main.mp4"], photos: [] };
  const quoteButton = {
    quote: true, id: "11", videos: [], photos: [{ url: "https://pbs.twimg.com/media/gallery?format=jpg&name=orig", ext: "jpg" }],
  };
  assert.deepEqual(prepareScan("/home").scan(), [mainButton, quoteButton]);

  mainHasPermalink = false;
  const { scan: scanOpenedPost, requests: openedPostRequests } = prepareScan("/author/status/10");
  assert.deepEqual(scanOpenedPost(), [mainButton, quoteButton]);
  player.currentSrc = "blob:https://x.com/player";
  // После запуска плеера адрес скачивания остаётся у основного поста.
  assert.deepEqual(scanOpenedPost(), [mainButton, quoteButton]);
  assert.deepEqual(openedPostRequests, []);
  assert.deepEqual(prepareScan("/author/status/10", mainButton.videos[0], true).scan(), [
    { ...mainButton, photos: [{ url: "https://pbs.twimg.com/media/own?format=jpg&name=orig", ext: "jpg" }] },
    quoteButton,
  ]);

  const coldOpen = prepareScan("/author/status/10");
  assert.deepEqual(coldOpen.scan(), [quoteButton]);
  assert.deepEqual(coldOpen.scan(), [quoteButton]);
  assert.deepEqual(coldOpen.requests.map(({ tweetId }) => tweetId), ["10"]);

  const gallery = { type: "photo", media_url_https: "https://pbs.twimg.com/media/gallery.jpg" };
  const html = `<!doctype html><script>${relayStatusScript(gallery)}</script>`;
  const relay = runHook(null, "complete", html);
  relay.window.location.pathname = "/author/status/10";
  relay.events.get("message")({ source: relay.window, data: coldOpen.requests[0] });
  await new Promise(setImmediate);
  coldOpen.receive(relay.messages[0]);
  assert.deepEqual(coldOpen.scan(), [
    { ...mainButton, videos: ["https://video.twimg.com/high.mp4"] },
    quoteButton,
  ]);
  assert.equal(coldOpen.requests.length, 1);

  // В ячейке ленты адрес вкладки относится к обсуждаемому посту, а не к ответу.
  main.closest = (selector) => selector.includes("li[data-index]") ? {} : null;
  const reply = prepareScan("/author/status/10", mainButton.videos[0]);
  assert.deepEqual(reply.scan(), [quoteButton]);
  assert.deepEqual(reply.requests, []);
});

test("читает MP4 из удалённого скрипта первого экрана, без GraphQL", () => {
  const { messages, notifyMutation } = runHook(null, "loading");
  const removed = { nodeName: "SCRIPT", textContent: relayStatusScript() };
  notifyMutation([{ addedNodes: [], removedNodes: [removed] }]);
  notifyMutation([{ addedNodes: [], removedNodes: [removed] }]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data["10"].videos[0], "https://video.twimg.com/high.mp4");
  assert.equal(messages[0].data["11"].photos[0].url, "https://pbs.twimg.com/media/new?format=png&name=orig");
});

test("однократно перечитывает HTML открытого поста для холодной загрузки", async () => {
  const html = `<!doctype html><script>${relayStatusScript()}</script>`;
  const { window, messages, requests, events } = runHook(null, "complete", html);
  const notify = events.get("message");
  const data = { source: "xvd-extension", type: "read-status-media", tweetId: "10" };
  notify({ source: window, data: { ...data, tweetId: "11" } });
  notify({ source: window, data: { ...data, url: "https://example.com" } });
  notify({ source: window, data });
  await new Promise(setImmediate);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/main/status/10");
  assert.equal(requests[0].options.mode, "same-origin");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data["10"].videos[0], "https://video.twimg.com/high.mp4");
  assert.equal(messages[0].data["10"].quoteId, "11");
});

test("читает отложенное медиа первого экрана без запроса GraphQL", async () => {
  const { window, messages, notifyMutation, events, stopped } = runHook(null, "loading");
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  window.$_TSR = { router: { dehydratedData: promise } };
  const scriptMutation = [{ addedNodes: [], removedNodes: [{ nodeName: "SCRIPT" }] }];
  notifyMutation(scriptMutation);
  notifyMutation(scriptMutation);
  delete window.$_TSR;
  events.get("DOMContentLoaded")();
  resolve({ data: { post: { rest_id: "3", media_entities2: media } } });
  await new Promise(setImmediate);
  assert.equal(stopped(), true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data["3"].videos[0], "https://video.twimg.com/high.mp4");
});
