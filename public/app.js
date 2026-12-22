"use strict";

const el = (id) => document.getElementById(id);
const MEMORY_THRESHOLD = 256 * 1024 * 1024;
const DISK_WINDOW = 12 * 1024 * 1024;
const DISK_BLOCK = 512 * 1024;
const LEGACY_CHUNK = 32 * 1024;
const MAX_CHUNK = 64 * 1024;
const READ_SIZE = 2 * 1024 * 1024;
const BUFFER_HIGH = 2 * 1024 * 1024;
const BUFFER_LOW = 1024 * 1024;
const CHANNEL = "sideband-file-v1";
const CODE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{10}$/;
const JOB_ID = /^[0-9a-f]{24}$/;
const BATCH_COUNT = 50;
const ARCHIVE_MEMORY_THRESHOLD = 64 * 1024 * 1024;
const ARCHIVE_NAME = "sideband-files.zip";
let mode = "share";
let session = null;
let generation = 0;
let transfer = null;
const downloads = new Map();
let archiveTask = null;
let preparedArchive = null;
let zipLibrary = null;
let bufferedDownloads = 0;
const sendQueue = [];
let incomingBatch = null;
let pollTimer;
let connectTimer;
let transferTimer;
let nearbyAvailable;
let nearbyKey;

async function api(path, data) {
  const response = await fetch(`/api/${path}`, {
    ...(data ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) } : {}),
    cache: "no-store",
    signal: AbortSignal.timeout(9000),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || "Pairing server unavailable.");
    error.status = response.status;
    throw error;
  }
  return result;
}

function pairError(message = "") {
  el("pair-error").textContent = message;
  el("pair-error").hidden = !message;
}

function linkStatus(text, phase = "idle") {
  el("link-status").textContent = text;
  el("console").dataset.state = phase;
}

function render() {
  const open = session?.channel?.readyState === "open";
  el("mode-share").setAttribute("aria-pressed", mode === "share");
  el("mode-join").setAttribute("aria-pressed", mode === "join");
  el("mode-share").disabled = open;
  el("mode-join").disabled = open;
  el("share-panel").hidden = open || mode !== "share";
  el("join-panel").hidden = open || mode !== "join";
  el("connected-panel").hidden = !open;
  el("copy").disabled = !session || !!session.pc;
  el("renew").disabled = !!session?.pc;
  el("join").disabled = !!session;
  el("code").textContent = session?.code ? formatCode(session.code) : "••••• · •••••";
  const available = !!open;
  el("drop").setAttribute("aria-disabled", !available);
  el("browse").disabled = !available;
  el("browse-photos").disabled = !available;
  el("drop-title").textContent = open ? "Drop files or photos here" : "Pair a device to send files";
  el("drop-copy").textContent = open ? "Or browse to select multiple items." : "Once connected, select or drop files and photos here.";
  const queued = sendQueue.length;
  el("queue-note").hidden = !queued;
  if (queued) el("queue-note").textContent = `${queued} ${queued === 1 ? "file" : "files"} waiting to send`;
  el("nearby-area").hidden = open;
  el("location-area").hidden = !open;
  el("nearby-option").hidden = !nearbyAvailable || mode !== "share" || session?.side !== "host" || !!session.pc;
  renderNearby(open ? [] : session?.nearby || []);
  renderLocation(open ? session : null);
}

function renderNearby(devices) {
  const discover = el("discover").checked;
  const waiting = mode === "share" && session?.side === "host" && !session.pc;
  let status;
  if (nearbyAvailable === undefined) status = "Checking local discovery…";
  else if (!nearbyAvailable) status = "Use an invite or code. Local discovery isn’t available here.";
  else if (!waiting) status = "Start a link to look for nearby devices.";
  else if (!discover) status = "Opt in to see other visible devices on this LAN.";
  else if (session.nearbyName) status = devices.length
    ? `You’re ${session.nearbyName}. Select a device to connect.`
    : `You’re ${session.nearbyName}. No other visible devices yet.`;
  else status = "Looking for visible devices…";
  if (el("nearby-status").textContent !== status) el("nearby-status").textContent = status;
  const visible = waiting && discover ? devices : [];
  const key = visible.map(device => device.id).join(",");
  if (nearbyKey === key) return;
  nearbyKey = key;
  el("nearby-list").replaceChildren(...visible.map(device => {
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "map-action";
    button.textContent = `${device.name} ↗`;
    button.onclick = () => {
      mode = "join";
      el("join-code").value = "";
      begin("guest", { nearbyId: device.id });
    };
    row.append(button);
    return row;
  }));
}

function renderLocation(context) {
  const own = context?.ownLocation || null;
  const peer = context?.peerLocation || null;
  deviceGlobe(own, peer);
  el("map-legend").hidden = !own && !peer;
  el("legend-self").hidden = !own;
  el("legend-peer").hidden = !peer;
  const hint = context?.sameLan ? "Paired on this LAN. Only your paired device can see your pin."
    : "Only your paired device can see your pin.";
  const status = own || peer ? "Pins show approximate locations sent by the devices." : hint;
  const text = context?.locationHint || status;
  if (el("location-status").textContent !== text) el("location-status").textContent = text;
  el("share-location").disabled = !!context?.locating;
  el("share-location").textContent = own ? "Stop sharing location" : "Share approximate location";
}

function shareLocation() {
  const context = session;
  if (context?.channel?.readyState !== "open" || context.locating) return;
  function update(point, hint = "") {
    if (context !== session || context.channel.readyState !== "open") return;
    context.locating = false;
    context.locationHint = hint;
    if (point !== undefined) {
      try {
        context.channel.send(JSON.stringify({ kind: "location", point }));
        context.ownLocation = point;
      } catch {
        context.locationHint = "Could not update location. Check the connection.";
      }
    }
    renderLocation(context);
  }
  if (context.ownLocation) return update(null);
  if (!window.isSecureContext || !navigator.geolocation) {
    return update(undefined, "Location sharing needs HTTPS and browser location access.");
  }
  context.locating = true;
  context.locationHint = "Waiting for browser location permission…";
  renderLocation(context);
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    const coarse = value => Math.round(value * 2) / 2;
    update({ lat: coarse(coords.latitude), lon: coarse(coords.longitude) });
  }, () => update(undefined, "Location wasn’t available. Check browser permissions to try again."),
  { timeout: 12000, maximumAge: 60000, enableHighAccuracy: false });
}

function formatCode(code) {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

function leave(room) {
  if (!room) return;
  const { code, token } = room;
  navigator.sendBeacon("/api/leave", new Blob([JSON.stringify({ code, token })], { type: "application/json" }));
}

function stopSession() {
  generation++;
  clearTimeout(pollTimer);
  clearTimeout(connectTimer);
  clearTimeout(transferTimer);
  const old = session;
  session = null;
  sendQueue.length = 0;
  incomingBatch = null;
  if (old) {
    old.channel?.close();
    old.pc?.close();
    leave(old);
  }
  if (transfer) {
    transfer.resume?.();
    discardSink(transfer.sink);
    transfer = null;
    activity(el("activity-name").textContent, "Transfer stopped.");
  }
  el("invite").hidden = true;
  el("copy").firstChild.nodeValue = "Copy invite link ";
  render();
}

function failure(context, text) {
  if (context !== session) return;
  stopSession();
  linkStatus("Link offline", "offline");
  pairError(text);
}

async function begin(side, invite = {}) {
  stopSession();
  const turn = generation;
  pairError();
  linkStatus(side === "host" ? "Setting up pairing" : "Looking for other device");
  const button = el(side === "host" ? "renew" : "join");
  button.disabled = true;
  try {
    if (!window.RTCPeerConnection) throw new Error("This browser does not support direct transfers. Try a current browser over HTTPS.");
    const config = await api("config");
    if (turn !== generation) return;
    nearbyAvailable = config.nearby === true;
    const room = await api(side === "host" ? "room" : "join", invite);
    if (turn !== generation) return leave(room);
    session = { ...room, side, config, pendingIce: [], signaling: Promise.resolve(), errors: 0 };
    linkStatus(side === "host" ? "Waiting for other device" : "Connecting devices");
    render();
    poll(session);
  } catch (error) {
    if (turn !== generation) return;
    linkStatus("Link offline", "offline");
    pairError(error.status || !window.RTCPeerConnection ? error.message : "Could not reach the pairing server. Try again.");
    render();
  }
}

function selectMode(next) {
  if (session?.channel?.readyState === "open" || mode === next) return;
  mode = next;
  if (mode === "share") begin("host");
  else {
    stopSession();
    pairError();
    linkStatus("Enter a pairing code");
    el("join-code").focus();
  }
}

function signal(context, kind, value) {
  context.signaling = context.signaling.then(() => {
    if (session === context) return api("signal", { code: context.code, token: context.token, signal: { kind, value } });
  }).catch(() => {
    if (context.channel?.readyState !== "open") failure(context, "Could not exchange connection details. Start a new link.");
  });
  return context.signaling;
}

async function poll(context) {
  if (context !== session || context.channel?.readyState === "open") return;
  try {
    const result = await api("poll", { code: context.code, token: context.token, discover: el("discover").checked });
    if (context !== session) return;
    context.errors = 0;
    context.nearby = result.nearby || [];
    context.nearbyName = result.nearbyName;
    context.sameLan = result.sameLan === true || context.sameLan;
    renderNearby(context.nearby);
    if (result.paired && !context.pc) await negotiate(context);
    for (const message of result.messages) {
      if (context !== session) return;
      if (message.kind === "ice") {
        if (context.pc.remoteDescription) await context.pc.addIceCandidate(message.value);
        else context.pendingIce.push(message.value);
      } else {
        await context.pc.setRemoteDescription(message.value);
        for (const candidate of context.pendingIce.splice(0)) await context.pc.addIceCandidate(candidate);
        if (message.kind === "offer") {
          await context.pc.setLocalDescription(await context.pc.createAnswer());
          await signal(context, "answer", context.pc.localDescription.toJSON());
        }
      }
    }
  } catch (error) {
    if (context !== session || context.channel?.readyState === "open") return;
    if (error.status === 404) {
      failure(context, context.pc ? "The other device left or the code expired. Start a new link." : error.message);
      return;
    }
    if (context.pc || ++context.errors >= 3) {
      failure(context, "Could not set up the direct link. Make sure both tabs are open and try a new code.");
      return;
    }
  }
  if (context === session && context.channel?.readyState !== "open") pollTimer = setTimeout(() => poll(context), 900);
}

async function negotiate(context) {
  const pc = new RTCPeerConnection(context.config);
  context.pc = pc;
  linkStatus("Connecting devices");
  render();
  const blocked = "No direct route found. Try the same Wi-Fi or a different network. No file was uploaded.";
  connectTimer = setTimeout(() => failure(context, blocked), 28000);
  pc.onicecandidate = ({ candidate }) => {
    if (candidate && candidate.type !== "relay") signal(context, "ice", candidate.toJSON());
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") {
      failure(context, context.wasOpen ? "The direct connection was lost. Pair again to continue." : blocked);
    }
  };
  if (context.side === "host") {
    setupChannel(context, pc.createDataChannel(CHANNEL, { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    await signal(context, "offer", pc.localDescription.toJSON());
  } else {
    pc.ondatachannel = ({ channel }) => {
      if (context.channel || channel.label !== CHANNEL || !channel.ordered) channel.close();
      else setupChannel(context, channel);
    };
  }
}

function setupChannel(context, channel) {
  context.channel = channel;
  channel.binaryType = "arraybuffer";
  channel.bufferedAmountLowThreshold = BUFFER_LOW;
  channel.onopen = () => {
    if (context !== session) return;
    clearTimeout(connectTimer);
    clearTimeout(pollTimer);
    context.wasOpen = true;
    linkStatus("Direct connection active", "open");
    pairError();
    render();
  };
  channel.onclose = () => failure(context, "The other device disconnected. Start or join a new link.");
  channel.onerror = () => failure(context, "The connection was interrupted. Pair the devices again.");
  channel.onmessage = ({ data }) => {
    if (context !== session) return;
    try {
      processMessage(context, data);
    } catch {
      failure(context, "Transfer could not be verified. Pair the devices again to retry.");
    }
  };
}

function bytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`;
  if (size >= 1024 ** 4) return `${(size / 1024 ** 4).toFixed(1)} TiB`;
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(1)} GiB`;
  return `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

function activity(name, status, actions = [], ratio = null) {
  el("activity").hidden = false;
  el("activity-name").textContent = name;
  el("activity-state").textContent = status;
  const track = el("progress");
  track.hidden = ratio === null;
  if (ratio !== null) track.value = ratio;
  el("activity-actions").replaceChildren(...actions);
}

function action(label, onClick, primary = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `button ${primary ? "primary" : "quiet"}`;
  button.textContent = label;
  button.onclick = onClick;
  return button;
}

function send(channel, kind, id, extra = {}) {
  channel.send(JSON.stringify({ kind, id, ...extra }));
}

function watchTransfer(context) {
  clearTimeout(transferTimer);
  transferTimer = setTimeout(() => failure(context, "The transfer timed out. Pair again to retry."), 120000);
}

function finish() {
  clearTimeout(transferTimer);
  transfer = null;
  render();
  if (sendQueue.length && !incomingBatch) queueMicrotask(pumpQueue);
}

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, "0")).join("");
}

function chooseFiles(files) {
  if (session?.channel?.readyState !== "open" || !files.length) return;
  const selected = Array.from(files).filter(file => Number.isSafeInteger(file.size));
  if (!selected.length && !transfer) {
    activity("No files queued", "This browser could not read the selected file sizes.");
    return;
  }
  for (let offset = 0; offset < selected.length; offset += BATCH_COUNT) {
    const group = selected.slice(offset, offset + BATCH_COUNT);
    const total = group.reduce((sum, file) => sum + file.size, 0);
    const batch = group.length > 1 && Number.isSafeInteger(total)
      ? { id: newId(), length: group.length, total } : null;
    group.forEach((file, index) => sendQueue.push({
      id: newId(), name: (file.name || "download").slice(0, 250), file, size: file.size,
      batch, index, phase: "offered",
    }));
  }
  render();
  pumpQueue();
}

function pumpQueue() {
  const context = session;
  if (context?.channel?.readyState !== "open" || transfer || incomingBatch || !sendQueue.length) return;
  const job = sendQueue.shift();
  try {
    send(context.channel, "file", job.id, {
      name: job.name, size: job.size, stream: true,
      ...(job.batch ? { batch: job.batch, index: job.index } : {}),
    });
    transfer = job;
    watchTransfer(context);
    activity(job.name, job.batch
      ? `File ${job.index + 1} of ${job.batch.length} · ${job.index ? "Preparing transfer" : "Waiting for batch approval"}`
      : `${bytes(job.size)} · Waiting for the other device to accept`);
    render();
  } catch {
    failure(context, "The file could not be offered. Pair the devices again.");
  }
}

function skipQueuedBatch(job) {
  if (!job.batch) return;
  while (sendQueue[0]?.batch === job.batch) sendQueue.shift();
}

function browserStorage() {
  return !!(navigator.storage?.getDirectory && window.FileSystemFileHandle?.prototype.createWritable);
}

function storageMode() {
  if (typeof window.showSaveFilePicker === "function") return "picker";
  if (browserStorage()) return "browser";
  return null;
}

async function openSink(job, type) {
  if (type === "picker") {
    const handle = await window.showSaveFilePicker({ suggestedName: job.name });
    return { writer: await handle.createWritable(), type };
  }
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle("sideband-incoming", { create: true });
  const key = crypto.randomUUID();
  const handle = await directory.getFileHandle(key, { create: true });
  const remove = () => directory.removeEntry(key).catch(() => {});
  try {
    return { writer: await handle.createWritable(), type, handle, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

async function discardSink(sink) {
  if (!sink) return;
  await sink.writer.abort().catch(() => {});
  await sink.remove?.();
}

function queueDiskWrite(context, job, data) {
  const source = new Uint8Array(data);
  let offset = 0;
  while (offset < source.byteLength) {
    job.block ||= new Uint8Array(DISK_BLOCK);
    const take = Math.min(source.byteLength - offset, DISK_BLOCK - job.blockUsed);
    job.block.set(source.subarray(offset, offset + take), job.blockUsed);
    offset += take;
    job.blockUsed += take;
    if (job.blockUsed === DISK_BLOCK || (job.received === job.size && offset === source.byteLength)) {
      const block = job.block.subarray(0, job.blockUsed);
      job.block = null;
      job.blockUsed = 0;
      job.writes = job.writes.then(async () => {
        if (context !== session || job !== transfer) return;
        await job.sink.writer.write(block);
        if (context !== session || job !== transfer) return;
        job.written += block.byteLength;
        send(context.channel, "written", job.id, { count: job.written });
        updateProgress(job, job.written, "Receiving");
      }).catch(() => failure(context, "Could not save the file. Check free storage and write permissions."));
    }
  }
}

async function completeIncoming(context, job) {
  const { sink } = job;
  job.phase = "saving";
  try {
    let blob;
    if (sink) {
      await job.writes;
      if (context !== session || transfer !== job) return;
      if (job.written !== job.size) throw Error();
      await sink.writer.close();
      if (context !== session || transfer !== job) return;
      if (sink.type === "browser") blob = await sink.handle.getFile();
    } else {
      blob = new Blob(job.chunks, { type: "application/octet-stream" });
    }
    if (context !== session || transfer !== job) return;
    if (incomingBatch) {
      incomingBatch.next++;
      incomingBatch.left -= job.size;
      if (incomingBatch.next === incomingBatch.length) incomingBatch = null;
    }
    if (blob) addDownload(job, blob, sink?.remove);
    send(context.channel, "received", job.id);
    finish();
    if (incomingBatch) watchTransfer(context);
    const status = blob ? "Ready in received files" : "Saved to your device";
    activity(job.name, `${bytes(job.size)}${averageRate(job)} · ${status}`, [], 1);
  } catch {
    failure(context, "Could not finish saving the file. Check free storage and write permissions.");
  }
}

function addDownload(job, blob, remove) {
  const url = URL.createObjectURL(blob);
  const row = document.createElement("li");
  const info = document.createElement("div");
  info.className = "download-info";
  const name = document.createElement("strong");
  name.textContent = job.name;
  const size = document.createElement("span");
  size.className = "drop-copy";
  size.textContent = bytes(job.size);
  info.append(name, size);
  const link = document.createElement("a");
  link.className = "button primary";
  link.href = url;
  link.download = job.name;
  link.textContent = "Download file";
  link.setAttribute("aria-label", `Download ${job.name}`);
  const memory = remove ? 0 : job.size;
  bufferedDownloads += memory;
  function release() {
    URL.revokeObjectURL(url);
    remove?.();
    bufferedDownloads -= memory;
    downloads.delete(release);
    row.remove();
    if (!downloads.size) releaseArchive();
    updateDownloadControls();
  }
  const clear = action("Clear", () => { if (!archiveTask) release(); });
  downloads.set(release, { name: job.name, blob, clear });
  clear.setAttribute("aria-label", `Clear ${job.name}`);
  row.append(info, link, clear);
  el("downloads-list").append(row);
  updateDownloadControls();
}

function updateDownloadControls() {
  el("downloads").hidden = !downloads.size;
  el("download-all").disabled = !!archiveTask;
  el("clear-all").disabled = !!archiveTask;
  for (const { clear } of downloads.values()) clear.disabled = !!archiveTask;
}

function archiveStatus(message = "") {
  el("archive-status").textContent = message;
  el("archive-status").hidden = !message;
}

function releaseArchive() {
  if (!preparedArchive) return;
  URL.revokeObjectURL(preparedArchive.url);
  preparedArchive.remove?.();
  preparedArchive = null;
  el("archive-link").hidden = true;
  el("archive-link").removeAttribute("href");
}

function zipEngine() {
  if (window.zip?.ZipWriter) return Promise.resolve(window.zip);
  zipLibrary ||= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/vendor/zip-core.min.js";
    script.onload = () => window.zip?.ZipWriter ? resolve(window.zip) : reject(new Error("ZIP unavailable"));
    script.onerror = () => {
      script.remove();
      reject(new Error("ZIP unavailable"));
    };
    document.head.append(script);
  }).catch(error => {
    zipLibrary = null;
    throw error;
  });
  return zipLibrary;
}

function archiveEntryName(original, used) {
  const encoder = new TextEncoder();
  let name = original.normalize().replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_").replace(/[. ]+$/g, "").trim();
  while (encoder.encode(name).length > 220) name = Array.from(name).slice(0, -1).join("");
  if (!name) name = "download";
  if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) name = `_${name}`;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let unique = name;
  for (let number = 2; used.has(unique.toLowerCase()); number++) unique = `${stem} (${number})${extension}`;
  used.add(unique.toLowerCase());
  return unique;
}

async function downloadAll() {
  if (!downloads.size || archiveTask) return;
  const items = [...downloads.values()];
  const total = items.reduce((sum, item) => sum + item.blob.size, 0);
  const target = total > ARCHIVE_MEMORY_THRESHOLD ? storageMode() : null;
  if (total > ARCHIVE_MEMORY_THRESHOLD && !target) {
    archiveStatus("This ZIP needs disk-backed saving. Use a compatible browser over HTTPS or download the files individually.");
    return;
  }
  releaseArchive();
  const task = { controller: new AbortController(), sink: null };
  archiveTask = task;
  updateDownloadControls();
  archiveStatus("Preparing ZIP…");
  try {
    // Ask for the destination before any other await, while the click is active.
    if (target) task.sink = await openSink({ name: ARCHIVE_NAME }, target);
    const { ZipWriter, BlobWriter, BlobReader } = await zipEngine();
    const output = task.sink?.writer || new BlobWriter("application/zip");
    const zip = new ZipWriter(output, { level: 0, useWebWorkers: false });
    const names = new Set();
    const { signal } = task.controller;
    for (const [index, item] of items.entries()) {
      signal.throwIfAborted();
      archiveStatus(`Packing ${index + 1} of ${items.length} files…`);
      await zip.add(archiveEntryName(item.name, names), new BlobReader(item.blob), { signal });
    }
    signal.throwIfAborted();
    await zip.close();
    if (target === "picker") {
      archiveStatus(`ZIP saved with ${items.length} ${items.length === 1 ? "file" : "files"}.`);
    } else {
      const blob = target === "browser" ? await task.sink.handle.getFile() : await output.getData();
      signal.throwIfAborted();
      preparedArchive = { url: URL.createObjectURL(blob), remove: task.sink?.remove };
      const link = el("archive-link");
      link.href = preparedArchive.url;
      link.download = ARCHIVE_NAME;
      link.hidden = false;
      archiveStatus(`ZIP ready with ${items.length} ${items.length === 1 ? "file" : "files"}. Use Save ZIP if the download doesn’t start.`);
      link.click();
    }
  } catch (error) {
    await discardSink(task.sink);
    archiveStatus(error.name === "AbortError" ? "ZIP download cancelled."
      : "Could not create the ZIP. Check available storage or download the files individually.");
  } finally {
    archiveTask = null;
    updateDownloadControls();
  }
}

el("download-all").onclick = downloadAll;
el("clear-all").onclick = () => {
  if (archiveTask || !downloads.size) return;
  if (!window.confirm("Clear all received files from Sideband? Files already saved to your device won’t be deleted.")) return;
  for (const release of downloads.keys()) release();
  archiveStatus();
};

function processMessage(context, data) {
  const channel = context.channel;
  const job = transfer;
  if (data instanceof ArrayBuffer) {
    if (job?.phase !== "receiving" || !data.byteLength || data.byteLength > MAX_CHUNK || job.received + data.byteLength > job.size) throw Error();
    job.received += data.byteLength;
    if (job.sink) {
      if (job.received - job.written > DISK_WINDOW) throw Error();
      queueDiskWrite(context, job, data);
    } else {
      job.chunks.push(data);
      updateProgress(job, job.received, "Receiving");
    }
    return;
  }
  if (typeof data !== "string" || data.length > 1800) throw Error();
  const { kind, id, name, size, point, maxChunk, stream, count, batch, index } = JSON.parse(data);
  if (kind === "location") {
    if (point === null) context.peerLocation = null;
    else if (point && Number.isFinite(point.lat) && Number.isFinite(point.lon)
      && Math.abs(point.lat) <= 90 && Math.abs(point.lon) <= 180) {
      context.peerLocation = { lat: Math.round(point.lat * 2) / 2, lon: Math.round(point.lon * 2) / 2 };
    } else return;
    renderLocation(context);
    return;
  }
  if (typeof id !== "string" || !JOB_ID.test(id)) throw Error();
  if (kind === "busy" && id === context.parkedOffer) {
    context.parkedOffer = null;
    return;
  }
  if (kind === "file") {
    if (typeof name !== "string" || !name || name.length > 250 || !Number.isSafeInteger(size) || size < 0) throw Error();
    if (batch && (stream !== true || typeof batch.id !== "string" || !JOB_ID.test(batch.id)
      || !Number.isSafeInteger(batch.length) || batch.length < 2 || batch.length > BATCH_COUNT
      || !Number.isSafeInteger(batch.total) || batch.total < size
      || !Number.isSafeInteger(index) || index < 0 || index >= batch.length)) throw Error();
    if (job) {
      // If new offers cross, the guest parks its offer while the host's runs.
      if (context.side !== "guest" || job.phase !== "offered" || job.index !== 0 || index > 0 || context.parkedOffer) {
        return send(channel, "busy", id);
      }
      context.parkedOffer = job.id;
      sendQueue.unshift({ ...job, id: newId() });
      transfer = null;
      clearTimeout(transferTimer);
    }
    if (incomingBatch && (!batch || batch.id !== incomingBatch.id)) return send(channel, "busy", id);
    if (incomingBatch && (index !== incomingBatch.next || batch.length !== incomingBatch.length
      || batch.total !== incomingBatch.total || size > incomingBatch.left
      || (index === batch.length - 1 && size !== incomingBatch.left))) throw Error();
    if (!incomingBatch && batch && index !== 0) return send(channel, "decline", id);
    const filename = name.replace(/[/\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "_");
    const total = batch?.total ?? size;
    const diskRequired = total > MEMORY_THRESHOLD - bufferedDownloads;
    const target = stream !== true ? null : batch ? (browserStorage() ? "browser" : null) : storageMode();
    const incoming = { id, name: filename, size, phase: "offered-to-us", chunks: [], received: 0, batch };
    if (incomingBatch) {
      transfer = incoming;
      watchTransfer(context);
      respond(context, incoming, true, incomingBatch.target);
      return;
    }
    if (diskRequired && !target) {
      activity(filename, "This transfer needs more local storage. Try an HTTPS browser with local file storage, or free space in Received files.");
      send(channel, "storage-unavailable", id);
      finish();
      return;
    }
    transfer = incoming;
    watchTransfer(context);
    const options = [];
    if (!diskRequired) options.push(action(batch ? `Accept ${batch.length} files` : "Accept", () => respond(context, incoming, true), true));
    if (target && (diskRequired || target === "picker")) {
      const label = batch ? `Accept ${batch.length} files` : target === "picker" ? "Choose where to save" : "Accept large file";
      options.push(action(label, () => respond(context, incoming, true, target), diskRequired));
    }
    options.push(action("Decline", () => respond(context, incoming, false)));
    const note = diskRequired && target === "browser" ? " · Temporarily stored on this device" : "";
    activity(batch ? `${batch.length} incoming files` : filename,
      `${bytes(total)}${batch ? ` · First file: ${filename}` : ""}${note}`, options);
    render();
    return;
  }
  if (!job || job.id !== id) throw Error();
  if (kind === "accept" && job.phase === "offered") {
    job.phase = "sending";
    job.started = performance.now();
    job.disk = stream === true;
    job.ack = 0;
    job.queued = 0;
    const cap = Number.isSafeInteger(maxChunk) && maxChunk > 0 ? maxChunk : LEGACY_CHUNK;
    const negotiated = context.pc.sctp?.maxMessageSize || LEGACY_CHUNK;
    streamFile(context, job, Math.min(MAX_CHUNK, cap, Math.floor(negotiated)));
  } else if ((kind === "decline" || kind === "busy") && job.phase === "offered") {
    skipQueuedBatch(job);
    finish();
    activity(job.name, kind === "busy" ? "The other device is busy. Try again in a moment." : "The other device declined the transfer.");
  } else if (kind === "storage-unavailable" && job.phase === "offered") {
    skipQueuedBatch(job);
    finish();
    activity(job.name, "The receiving browser cannot save this file. Have them open Sideband over HTTPS in a browser with large-file saving support.");
  } else if (kind === "written" && job.disk && ["sending", "awaiting-receipt"].includes(job.phase)) {
    if (!Number.isSafeInteger(count) || count <= job.ack || count > job.queued) throw Error();
    job.ack = count;
    job.resume?.();
    updateProgress(job, count, "Sending");
  } else if (kind === "end" && job.phase === "receiving" && job.received === job.size) {
    completeIncoming(context, job);
  } else if (kind === "received" && job.phase === "awaiting-receipt") {
    if (job.disk && job.ack !== job.size) throw Error();
    finish();
    activity(job.name, `${bytes(job.size)}${averageRate(job)} · Delivered to the other device`, [], 1);
  } else {
    throw Error();
  }
}

async function respond(context, job, accept, target = null) {
  if (session !== context || transfer !== job || job.phase !== "offered-to-us") return;
  if (target) {
    job.phase = "opening-storage";
    activity(job.name, "Preparing a local save destination…");
    try {
      const sink = await openSink(job, target);
      if (session !== context || transfer !== job) return discardSink(sink);
      job.sink = sink;
      job.written = 0;
      job.blockUsed = 0;
      job.writes = Promise.resolve();
    } catch (error) {
      if (session !== context || transfer !== job) return;
      job.phase = "offered-to-us";
      activity(job.name, error.name === "AbortError" ? "No save destination chosen." : "Could not open local storage. Check permissions and free space.", [
        action("Try again", () => respond(context, job, true, target), true),
        action("Decline", () => respond(context, job, false)),
      ]);
      return;
    }
  }
  try {
    send(context.channel, accept ? "accept" : "decline", job.id, accept ? { maxChunk: MAX_CHUNK, stream: !!job.sink } : {});
    if (accept) {
      if (job.batch && !incomingBatch) {
        incomingBatch = { ...job.batch, target, next: 0, left: job.batch.total };
      }
      job.phase = "receiving";
      job.started = performance.now();
      watchTransfer(context);
      activity(job.name, `Receiving · 0 B / ${bytes(job.size)}`, [], 0);
    } else {
      if (job.batch && incomingBatch?.id === job.batch.id) incomingBatch = null;
      finish();
      activity(job.name, "Transfer declined.");
    }
  } catch {
    failure(context, "Could not respond. Pair the devices again.");
  }
}

function updateProgress(job, count, verb) {
  const now = performance.now();
  if (job.lastUpdate && now - job.lastUpdate < 450 && count !== job.size) return;
  job.lastUpdate = now;
  watchTransfer(session);
  const progress = `${bytes(count)} / ${bytes(job.size)}`;
  activity(job.name, `${verb} · ${progress}${verb === "Receiving" ? averageRate(job, count) : ""}`, [], job.size ? count / job.size : 1);
}

function averageRate(job, count = job.size) {
  const elapsed = (performance.now() - job.started) / 1000;
  return elapsed >= 0.1 && count >= 1024 * 1024 ? ` · ${bytes(Math.round(count / elapsed))}/s avg` : "";
}

function waitForBuffer(channel) {
  return new Promise(resolve => {
    const done = () => {
      channel.removeEventListener("bufferedamountlow", done);
      channel.removeEventListener("closing", done);
      channel.removeEventListener("close", done);
      channel.removeEventListener("error", done);
      resolve();
    };
    channel.addEventListener("bufferedamountlow", done);
    channel.addEventListener("closing", done);
    channel.addEventListener("close", done);
    channel.addEventListener("error", done);
    if (channel.readyState !== "open" || channel.bufferedAmount <= BUFFER_LOW) done();
  });
}

async function streamFile(context, job, chunkSize) {
  const channel = context.channel;
  try {
    activity(job.name, `Sending · 0 B / ${bytes(job.size)}`, [], 0);
    // Read ahead in batches without placing the whole file in the send queue.
    const read = offset => job.file.slice(offset, offset + READ_SIZE).arrayBuffer()
      .then(buffer => new Uint8Array(buffer), () => null);
    let next = job.size ? read(0) : null;
    for (let offset = 0; offset < job.size;) {
      const batch = await next;
      if (!batch?.byteLength || !chunkSize) throw Error();
      const end = offset + batch.byteLength;
      next = end < job.size ? read(end) : null;
      for (let start = 0; start < batch.byteLength; start += chunkSize) {
        const queued = offset + Math.min(start + chunkSize, batch.byteLength);
        while (job.disk && queued - job.ack > DISK_WINDOW) {
          if (context !== session || channel.readyState !== "open") return;
          await new Promise(resolve => { job.resume = resolve; });
          job.resume = null;
        }
        if (channel.bufferedAmount >= BUFFER_HIGH) await waitForBuffer(channel);
        if (context !== session || channel.readyState !== "open") return;
        job.queued = queued;
        channel.send(batch.subarray(start, start + chunkSize));
        if (!job.disk) updateProgress(job, Math.max(0, queued - channel.bufferedAmount), "Sending");
      }
      offset = end;
    }
    job.phase = "awaiting-receipt";
    send(channel, "end", job.id);
    watchTransfer(context);
    activity(job.name, "Finishing transfer and waiting for delivery confirmation");
  } catch {
    failure(context, "The transfer was interrupted. Pair the devices again to retry.");
  }
}

el("mode-share").onclick = () => selectMode("share");
el("mode-join").onclick = () => selectMode("join");
el("renew").onclick = () => begin("host");
el("disconnect").onclick = () => {
  if (mode === "share") begin("host");
  else {
    stopSession();
    el("join-code").value = "";
    linkStatus("Enter a pairing code");
  }
};
el("join-panel").onsubmit = (event) => {
  event.preventDefault();
  const code = el("join-code").value.toUpperCase().replace(/[\s-]/g, "");
  if (!CODE.test(code)) return pairError("Enter the 10-character code from the other device.");
  begin("guest", { code });
};
el("discover").onchange = () => render();
el("share-location").onclick = shareLocation;
el("copy").onclick = async () => {
  const context = session;
  if (!context) return;
  const url = new URL(location.href);
  url.hash = `join=${formatCode(context.code)}`;
  try {
    await navigator.clipboard.writeText(url.href);
    if (context === session) el("copy").firstChild.nodeValue = "Link copied ";
  } catch {
    if (context !== session) return;
    const input = el("invite");
    input.value = url.href;
    input.hidden = false;
    input.focus();
    input.select();
  }
};
el("browse").onclick = () => el("file").click();
el("browse-photos").onclick = () => el("photos").click();
for (const input of [el("file"), el("photos")]) {
  input.onchange = () => {
    chooseFiles(input.files);
    input.value = "";
  };
}
const drop = el("drop");
window.addEventListener("dragover", (event) => {
  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
});
window.addEventListener("drop", (event) => {
  if (event.dataTransfer.files.length) event.preventDefault();
});
drop.ondragover = (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  const allowed = !el("browse").disabled;
  event.dataTransfer.dropEffect = allowed ? "copy" : "none";
  if (allowed) drop.dataset.over = "true";
};
drop.ondragleave = (event) => {
  if (!drop.contains(event.relatedTarget)) delete drop.dataset.over;
};
drop.ondrop = (event) => {
  event.preventDefault();
  delete drop.dataset.over;
  if (el("browse").disabled) return;
  chooseFiles(event.dataTransfer.files);
};
window.addEventListener("pagehide", () => {
  leave(session);
  discardSink(transfer?.sink);
  archiveTask?.controller.abort();
  discardSink(archiveTask?.sink);
  for (const release of downloads.keys()) release();
});
window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });

const inviteCode = new URLSearchParams(location.hash.slice(1)).get("join")?.toUpperCase().replace(/-/g, "");
if (inviteCode && CODE.test(inviteCode)) {
  history.replaceState(null, "", location.pathname + location.search);
  el("join-code").value = formatCode(inviteCode);
  selectMode("join");
} else {
  begin("host");
}
