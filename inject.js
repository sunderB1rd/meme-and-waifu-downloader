// Этот файл работает в контексте самой страницы (не в изолированном мире расширения),
// поэтому может перехватывать window.fetch и XMLHttpRequest, которые использует сам Twitter/X
// для подгрузки данных твитов (включая ссылки на видео и фото).

(function () {
  if (window.__xvdInjected) return;
  window.__xvdInjected = true;

  // Раньше здесь был список имён операций (TweetDetail, HomeTimeline и так
  // далее). X переименовывает их без предупреждения, и каждое переименование
  // означало молча пропавшие кнопки — так отвалилась лента на странице
  // пользователя. Плюс вкладки профиля («Медиа», «Ответы») ходят своими
  // операциями, которых в списке не было вовсе.
  //
  // Поэтому берём любой ответ GraphQL, а отбор делает сам разбор:
  // processTweetNode молча пропускает всё, где нет медиа. Цена — лишний
  // разбор JSON на ответах без твитов; выигрыш — расширение перестаёт
  // зависеть от того, как X сегодня называет свои запросы.
  const API_PATTERN = /\/graphql\//i;
  const STATUS_PAGE = /^\/(?:\w+|i\/web)\/status\/(\d+)\/?$/;

  function processTweetNode(node, found) {
    const legacy = node.legacy || {};

    const tweetId = node.rest_id || legacy.id_str;
    if (typeof tweetId !== "string" || !/^\d+$/.test(tweetId)) return;

    const quoted = node.quoted_tweet_results?.result ?? node.quoted_status_result?.result ??
      node.quotedPostResults?.result;
    const quote = quoted?.tweet ?? quoted;
    const quoteId = [quote?.rest_id, quote?.legacy?.id_str, legacy.quoted_status_id_str]
      .find((id) => typeof id === "string" && /^\d+$/.test(id) && id !== tweetId);
    const mediaLists = [node.media_entities2, legacy.extended_entities?.media,
      node.media_results?.result?.media, legacy.entities?.media]
      .filter((list) => Array.isArray(list) && list.length);
    if (!mediaLists.length && !quoteId) return;

    const screenName =
      (node.core &&
        node.core.user_results &&
        node.core.user_results.result &&
        node.core.user_results.result.legacy &&
        node.core.user_results.result.legacy.screen_name) ||
      (node.core &&
        node.core.user_results &&
        node.core.user_results.result &&
        node.core.user_results.result.core &&
        node.core.user_results.result.core.screen_name) ||
      null;

    const createdAt = Number(node.details?.created_at_ms) || node.details?.created_at ||
      legacy.created_at || null;

    const videos = [];
    const gifs = [];
    const photos = [];

    // В одном представлении могут быть только фото, а варианты видео — в другом.
    // Для каждого вида берём первый список с пригодными адресами.
    for (const mediaList of mediaLists) {
      const needPhotos = !photos.length;
      const needVideos = !videos.length;
      const needGifs = !gifs.length;
      for (const m of mediaList) {
        if (!m) continue;
        const type = m.type || { Photo: "photo", Video: "video", AnimatedGif: "animated_gif" }[m.__typename];
        if (type === "photo" && needPhotos && m.media_url_https) {
          // Сохраняем оригинальный формат: у Твиттера бывают и .jpg, и .png.
          // Принудительный format=jpg пережимал бы PNG с потерей качества.
          const extMatch = m.media_url_https.match(/\.(jpg|jpeg|png|webp)$/i);
          const ext = extMatch ? extMatch[1].toLowerCase() : "jpg";
          const base = m.media_url_https.replace(/\.(jpg|jpeg|png|webp)$/i, "");
          photos.push({ url: `${base}?format=${ext}&name=orig`, ext });
        } else if ((type === "video" && needVideos) || (type === "animated_gif" && needGifs)) {
          const variants = [m.video_info?.variants, m.media_results?.result?.stream_management?.variants]
            .filter(Array.isArray).flat();
          const mp4s = variants.filter(
            (v) => (v?.content_type || v?.type) === "video/mp4" && v.url
          );
          mp4s.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
          if (mp4s.length) (type === "animated_gif" ? gifs : videos).push(mp4s[0].url);
        }
      }
    }

    // Связь нужна и для поста без своих вложений: у карточки цитаты
    // в разметке может не быть ссылки на цитируемый пост.
    const previous = found[tweetId];
    if (videos.length || photos.length || gifs.length || quoteId) {
      found[tweetId] = {
        screenName: screenName ?? previous?.screenName ?? null,
        createdAt: createdAt ?? previous?.createdAt ?? null,
        videos: videos.length ? videos : previous?.videos ?? [],
        gifs: gifs.length ? gifs : previous?.gifs ?? [],
        photos: photos.length ? photos : previous?.photos ?? [],
        quoteId: quoteId ?? previous?.quoteId,
      };
    }
  }

  function extractMedia(root, onPromise) {
    const found = Object.create(null);
    const visited = new WeakSet();

    function walk(node) {
      if (!node || typeof node !== "object" || visited.has(node)) return;
      visited.add(node);
      if (onPromise && node instanceof Promise) {
        onPromise(node);
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (node.rest_id || node.legacy?.id_str) {
        try {
          processTweetNode(node, found);
        } catch (e) {
          /* ignore malformed node */
        }
      }
      for (const value of Object.values(node)) walk(value);
    }

    walk(root);
    return found;
  }

  function reportMedia(payload, onPromise) {
    let media;
    try {
      media = extractMedia(payload, onPromise);
    } catch (e) {
      return;
    }
    if (Object.keys(media).length) {
      window.postMessage({ source: "xvd-extension", type: "media", data: media }, "*");
    }
  }

  function readRelayPayloads(source) {
    if (!source?.includes("rest_id")) return;
    // В потоке HTML Relay передаёт ответ как JS-строку в поле value.
    // Декодируем строку и вложенный JSON, не выполняя скрипт страницы.
    for (const [, value] of source.matchAll(/\bvalue\s*:\s*("(?:\\[\s\S]|[^"\\])*")/g)) {
      if (!value.includes("rest_id")) continue;
      try {
        // Seroval использует \xNN, допустимые в JS-строках, но не в JSON.
        const literal = value.replace(/\\(\\|x[\da-f]{2})/gi, (escape, code) =>
          code === "\\" ? escape : `\\u00${code.slice(1)}`
        );
        reportMedia(JSON.parse(JSON.parse(literal)));
      } catch (e) {
        /* Пропускаем значения, в которых нет JSON. */
      }
    }
  }

  // Первый экран x-web приходит в HTML. TanStack держит данные гидратации
  // во временных объектах страницы, а отложенные значения — в промисах.
  function observeInitialMedia() {
    const watchedPromises = new WeakSet();
    const readScripts = new WeakMap();
    function watchPromise(promise) {
      if (watchedPromises.has(promise)) return;
      watchedPromises.add(promise);
      promise.then((payload) => reportMedia(payload, watchPromise)).catch(() => {});
    }
    function readInitialMedia() {
      reportMedia([window.$_TSR?.router, window.$R?.tsr], watchPromise);
      for (const script of document.scripts ?? []) readScript(script);
    }
    function readScript(script) {
      if (script?.nodeName !== "SCRIPT" || script.src) return;
      const source = script.textContent;
      if (!source || readScripts.get(script) === source.length) return;
      readScripts.set(script, source.length);
      readRelayPayloads(source);
    }

    readInitialMedia();
    if (document.readyState !== "loading") return;
    // Скрипт гидратации может удалить свой узел сразу после выполнения.
    const observer = new MutationObserver((records) => {
      let scriptChanged = false;
      for (const { target, addedNodes, removedNodes } of records) {
        for (const node of [target, ...addedNodes, ...removedNodes]) {
          if (node?.nodeName !== "SCRIPT") continue;
          readScript(node);
          scriptChanged = true;
        }
      }
      if (scriptChanged) readInitialMedia();
    });
    observer.observe(document, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", () => {
      observer.disconnect();
      readInitialMedia();
    }, { once: true });
  }

  // --- fetch hook ---
  const origFetch = window.fetch;
  let fetchedStatusId;
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== "xvd-extension" || event.data?.type !== "read-status-media") return;
    const pathname = window.location.pathname;
    const statusId = STATUS_PAGE.exec(pathname)?.[1];
    if (!statusId || statusId !== event.data.tweetId || statusId === fetchedStatusId) return;
    fetchedStatusId = statusId;

    // Если скрипты первого экрана уже удалены, перечитываем HTML только
    // текущего поста. Параметры запроса и адрес от content-скрипта не берём.
    origFetch.call(window, pathname, { mode: "same-origin", headers: { Accept: "text/html" } })
      .then((response) => response.ok ? response.text() : "")
      .then(readRelayPayloads)
      .catch(() => {});
  });

  window.fetch = function (...args) {
    const urlArg = args[0];
    // fetch принимает строку, Request (адрес в .url) и URL (адрес в .href).
    // Раньше проверялось только .url, поэтому вызов с объектом URL давал
    // undefined и такой запрос вообще не рассматривался.
    const url =
      typeof urlArg === "string"
        ? urlArg
        : (urlArg && (urlArg.url || urlArg.href)) || "";
    const promise = origFetch.apply(this, args);
    if (url && API_PATTERN.test(url)) {
      promise
        .then((res) => res.clone().json())
        .then(reportMedia)
        .catch(() => {});
    }
    return promise;
  };

  // --- XHR hook ---
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    // Сюда тоже может прийти объект URL, а не строка.
    this.__xvdUrl = url == null ? "" : String(url);
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__xvdUrl && API_PATTERN.test(this.__xvdUrl)) {
      this.addEventListener("load", function () {
        try {
          const data = this.responseType === "json" ? this.response : JSON.parse(this.responseText);
          reportMedia(data);
        } catch (e) {
          /* ignore */
        }
      }, { once: true });
    }
    return origSend.apply(this, args);
  };

  observeInitialMedia();
})();
