/**
 * The built-in test page served at `GET /`. Self-contained: no external assets.
 * The API key stays in the password field — it is not written to any storage.
 *
 * The inline script avoids template literals and backslashes so this file can hold it verbatim.
 */
export const TEST_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ViVid test page</title>
<style>
  body { font: 14px/1.4 system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; }
  label { display: block; margin-top: 0.75rem; }
  input, select, textarea { display: block; width: 100%; box-sizing: border-box; font: inherit; padding: 0.3rem; }
  textarea { min-height: 6rem; }
  button { margin-top: 1rem; font: inherit; padding: 0.4rem 1rem; }
  #status { margin-top: 1rem; white-space: pre-wrap; }
  #status.error { color: #b00020; }
  video { display: block; margin-top: 1rem; max-width: 100%; }
  #result a { display: inline-block; margin-top: 0.5rem; }
</style>
</head>
<body>
<h1>ViVid test page</h1>
<form id="form">
  <label>Provider
    <select id="provider">
      <option value="fal">fal</option>
      <option value="pika" selected>pika</option>
    </select>
  </label>
  <label>API key (sent with the request, not saved anywhere)
    <input id="apiKey" type="password" autocomplete="off" spellcheck="false" required>
  </label>
  <label>Model
    <input id="model" type="text" list="models" autocomplete="off" spellcheck="false" required>
  </label>
  <datalist id="models"></datalist>
  <label>Duration (seconds)
    <input id="duration" type="number" min="1" step="1" value="3">
  </label>
  <label>Resolution
    <select id="resolution">
      <option value="480p" selected>480p</option>
      <option value="720p">720p</option>
      <option value="1080p">1080p</option>
    </select>
  </label>
  <label>Prompt
    <textarea id="prompt" required></textarea>
  </label>
  <button id="generate" type="submit">Generate</button>
</form>
<div id="status"></div>
<div id="cost"></div>
<div id="result"></div>
<script>
(function () {
  // The first model of each provider is its default.
  var MODELS = {
    fal: [
      "fal-ai/kling-video/v3/pro/text-to-video",
      "minimax/h3-max/text-to-video"
    ],
    pika: [
      "pika/pika-h3-flex/text-to-video",
      "pika/pika-2.5/text-to-video",
      "alibaba/wan3.0-video/text-to-video",
      "kling/kling-3.0/text-to-video"
    ]
  };
  var POLL_MS = 3000;
  var MAX_POLL_ERRORS = 5;   // consecutive failed polls before giving up
  var MAX_COST_POLLS = 10;   // extra polls after success, waiting for the cost to settle

  function $(id) { return document.getElementById(id); }

  function useProvider() {
    var models = MODELS[$("provider").value] || [];
    var list = $("models");
    list.textContent = "";
    models.forEach(function (model) {
      var option = document.createElement("option");
      option.value = model;
      list.appendChild(option);
    });
    $("model").value = models[0] || "";
  }

  function setStatus(text, isError) {
    var el = $("status");
    el.textContent = text;
    el.className = isError ? "error" : "";
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // Resolves to the JSON body; rejects with the server's error message on a non-2xx answer.
  async function call(url, init) {
    var res = await fetch(url, init);
    var body = {};
    try { body = await res.json(); } catch (err) { body = {}; }
    if (!res.ok) {
      throw new Error((body && body.error) || ("HTTP " + res.status));
    }
    return body;
  }

  function showVideo(id) {
    var src = "/jobs/" + encodeURIComponent(id) + "/video";
    var video = document.createElement("video");
    video.controls = true;
    video.src = src;
    // The server answers ?download=1 with Content-Disposition: attachment, so this saves the clip.
    var link = document.createElement("a");
    link.href = src + "?download=1";
    link.textContent = "下載";
    $("result").appendChild(video);
    $("result").appendChild(link);
  }

  async function generate() {
    $("result").textContent = "";
    $("cost").textContent = "";
    var request = {
      model: $("model").value.trim(),
      prompt: $("prompt").value,
      resolution: $("resolution").value
    };
    var duration = Number($("duration").value);
    if ($("duration").value !== "" && isFinite(duration)) {
      request.durationSec = duration;
    }
    var started = Date.now();
    setStatus("submitting...", false);
    var job = await call("/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: $("provider").value,
        apiKey: $("apiKey").value.trim(),
        request: request
      })
    });

    var shown = false;
    var pollErrors = 0;
    var costPolls = 0;
    for (;;) {
      var seconds = Math.round((Date.now() - started) / 1000);
      if (job.status === "failed") {
        setStatus("failed: " + (job.error || "no error reported"), true);
        return;
      }
      if (job.status === "succeeded") {
        setStatus("succeeded", false);
        if (!shown) { showVideo(job.id); shown = true; }
        if (typeof job.costUsd === "number") {
          $("cost").textContent = "cost: $" + job.costUsd + " (USD)";
          return;
        }
        // Some providers settle the cost a little after the clip is ready.
        if (costPolls++ >= MAX_COST_POLLS) { return; }
      } else {
        setStatus("status: " + job.status + " (" + seconds + "s)", false);
      }
      await sleep(POLL_MS);
      try {
        job = await call("/jobs/" + encodeURIComponent(job.id));
        pollErrors = 0;
      } catch (err) {
        pollErrors += 1;
        if (pollErrors >= MAX_POLL_ERRORS) { throw err; }
        if (!shown) { setStatus("poll failed, retrying: " + err.message, true); }
      }
    }
  }

  $("provider").addEventListener("change", useProvider);
  $("form").addEventListener("submit", function (event) {
    event.preventDefault();
    var button = $("generate");
    button.disabled = true;
    generate().catch(function (err) {
      setStatus("error: " + (err && err.message ? err.message : String(err)), true);
    }).then(function () {
      button.disabled = false;
    });
  });
  useProvider();
})();
</script>
</body>
</html>
`;
