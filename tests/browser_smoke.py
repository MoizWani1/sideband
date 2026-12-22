"""Run against Sideband on :8000 and geckodriver on :4444."""

import base64
import io
import json
import os
import time
import zipfile
from urllib.error import HTTPError
from urllib.request import Request, urlopen

DRIVER = "http://localhost:4444"
APP = os.environ.get("SIDEBAND_TEST_URL", "http://localhost:8000").rstrip("/")
DISCOVERY = os.environ.get("SIDEBAND_TEST_DISCOVERY") == "1"
FILE_BYTES = int(os.environ.get("SIDEBAND_TEST_BYTES", "900000"))
LARGE = FILE_BYTES > 256 * 1024 * 1024
BATCH = os.environ.get("SIDEBAND_TEST_BATCH") == "1"
BULK = os.environ.get("SIDEBAND_TEST_BULK") == "1"


def request(path, data=None):
    body = None if data is None else json.dumps(data).encode()
    req = Request(DRIVER + path, data=body, headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=45) as response:
        return json.load(response)["value"]


def wait(test, label, seconds=20):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        value = test()
        if value:
            return value
        time.sleep(0.15)
    raise AssertionError(label)


def run():
    driver = request("/session", {"capabilities": {"alwaysMatch": {
        "browserName": "firefox", "moz:firefoxOptions": {"args": ["-headless"]},
    }}})
    base = "/session/" + driver["sessionId"]
    request(base + "/timeouts", {"script": 40000})

    def js(script):
        return request(base + "/execute/sync", {"script": script, "args": []})

    def go(url):
        request(base + "/url", {"url": url})

    def switch(handle):
        request(base + "/window", {"handle": handle})

    try:
        host = request(base + "/window")
        go(APP)
        code = wait(lambda: js("return document.querySelector('#code').textContent.match(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/)?.[0]"), "No code")
        guest = request(base + "/window/new", {"type": "tab"})["handle"]
        switch(guest)
        if DISCOVERY:
            go(APP)
            wait(lambda: js("return !document.querySelector('#nearby-option').hidden"), "Guest LAN discovery unavailable")
            js("document.querySelector('#discover').click()")
            switch(host)
            wait(lambda: js("return !document.querySelector('#nearby-option').hidden"), "Host LAN discovery unavailable")
            js("document.querySelector('#discover').click()")
            wait(lambda: js("return !!document.querySelector('#nearby-list button')"), "Nearby device was not discovered")
            js("document.querySelector('#nearby-list button').click()")
            switch(guest)
        else:
            go(APP + "/#join=" + code)
            assert js("return document.querySelector('#join-code').value") == code
            js("document.querySelector('#join').click()")
        wait(lambda: js("return document.querySelector('#console').dataset.state === 'open'"), "Devices did not pair")
        switch(host)
        wait(lambda: js("return !document.querySelector('#browse').disabled"), "Host did not connect")
        if LARGE:
            prepared = request(base + "/execute/async", {"args": [FILE_BYTES], "script": """
                const [size, done] = arguments;
                (async () => {
                  const root = await navigator.storage.getDirectory();
                  const handle = await root.getFileHandle('sideband-test-source.bin', {create: true});
                  const writer = await handle.createWritable();
                  const block = Uint8Array.from({length: 1024 * 1024}, (_, i) => (i * 31) % 251);
                  for (let offset = 0; offset < size; offset += block.length) {
                    await writer.write(block.subarray(0, Math.min(size - offset, block.length)));
                  }
                  await writer.close();
                  const files = new DataTransfer();
                  files.items.add(await handle.getFile());
                  const input = document.querySelector('#file');
                  input.files = files.files;
                  input.dispatchEvent(new Event('change'));
                  done(true);
                })().catch(error => done(String(error)));
            """})
            assert prepared is True, prepared
        else:
            js(f"const size = {FILE_BYTES};" + """const files = new DataTransfer();
              const data = Uint8Array.from({length: size}, (_, i) => (i * 31) % 251);
              files.items.add(new File([data], 'sample.bin'));
              const input = document.querySelector('#file');
              input.files = files.files;
              input.dispatchEvent(new Event('change'));""")
        switch(guest)
        label = "Accept large file" if LARGE else "Accept"
        wait(lambda: js(f"return document.querySelector('#activity-actions button')?.textContent === {json.dumps(label)}"), "No incoming file")
        started = time.monotonic()
        js("document.querySelector('#activity-actions button').click()")
        switch(host)
        wait(lambda: js("return document.querySelector('#activity-state').textContent.includes('Delivered')"), "No receipt", seconds=80 if LARGE else 20)
        elapsed = time.monotonic() - started
        switch(guest)
        assert js("return !!document.querySelector('#downloads-list a')"), "No download"
        result = request(base + "/execute/async", {"args": [FILE_BYTES, LARGE], "script": """
            const [size, large, done] = arguments;
            (async () => {
              const response = await fetch(document.querySelector('#downloads-list a').href);
              const reader = response.body.getReader();
              let offset = 0;
              for (;;) {
                const {done: end, value} = await reader.read();
                if (end) break;
                for (let i = 0; i < value.length; i++) {
                  const index = large ? (offset + i) % (1024 * 1024) : offset + i;
                  if (value[i] !== (index * 31) % 251) return done(false);
                }
                offset += value.length;
              }
              done(offset === size);
            })().catch(() => done(false));
        """})
        assert result, "Received bytes differ"
        if LARGE:
            js("document.querySelector('#downloads-list button').click()")
        if BATCH and not LARGE:
            switch(host)
            js("""const files = new DataTransfer();
                  files.items.add(new File(['first photo bytes'], 'first.jpg', {type:'image/jpeg'}));
                  files.items.add(new File(['second photo bytes'], 'second.png', {type:'image/png'}));
                  const input = document.querySelector('#photos');
                  const queued = new DataTransfer();
                  queued.items.add(new File(['third file bytes'], 'third.txt'));
                  input.files = files.files;
                  input.dispatchEvent(new Event('change'));
                  const drop = new DragEvent('drop', {dataTransfer:queued, bubbles:true, cancelable:true});
                  document.querySelector('#drop').dispatchEvent(drop);""")
            switch(guest)
            wait(lambda: js("return document.querySelector('#activity-actions button')?.textContent === 'Accept 2 files'"), "No batch offer")
            js("document.querySelector('#activity-actions button').click()")
            wait(lambda: js("return document.querySelectorAll('#downloads-list a').length === 3"), "Batch files not available together")
            wait(lambda: js("return document.querySelector('#activity-actions button')?.textContent === 'Accept'"), "Queued file was not offered after batch")
            js("document.querySelector('#activity-actions button').click()")
            wait(lambda: js("return document.querySelectorAll('#downloads-list a').length === 4"), "Queued file not received")
            received = request(base + "/execute/async", {"args": [], "script": """
                const done = arguments[0];
                Promise.all([...document.querySelectorAll('#downloads-list a')].slice(1)
                  .map(async a => [a.download, await (await fetch(a.href)).text()]))
                  .then(done, () => done(null));
            """})
            assert received == [["first.jpg", "first photo bytes"], ["second.png", "second photo bytes"],
                                ["third.txt", "third file bytes"]], received
            js("document.querySelectorAll('#downloads-list button')[1].click()")
            assert js("return document.querySelectorAll('#downloads-list a').length") == 3
            print("PASS: one acceptance for multiple photos, another file queued during sending, and independent downloads.")
        if BULK and not LARGE:
            prior_count = js("return document.querySelectorAll('#downloads-list a').length")
            switch(host)
            js("""const files = new DataTransfer();
                  files.items.add(new File(['another file with this name'], 'sample.bin'));
                  const input = document.querySelector('#file');
                  input.files = files.files;
                  input.dispatchEvent(new Event('change'));""")
            switch(guest)
            wait(lambda: js("return document.querySelector('#activity-actions button')?.textContent === 'Accept'"), "No duplicate-name offer")
            js("document.querySelector('#activity-actions button').click()")
            wait(lambda: js("return document.querySelectorAll('#downloads-list a').length") == prior_count + 1, "Missing duplicate-name file")
            js("document.querySelector('#download-all').click()")
            wait(lambda: js("return !document.querySelector('#archive-link').hidden"), "No ZIP download")
            if FILE_BYTES > 64 * 1024 * 1024:
                result = request(base + "/execute/async", {"args": [], "script": """
                    const done = arguments[0];
                    fetch(document.querySelector('#archive-link').href, {headers: {Range: 'bytes=-22'}})
                      .then(async response => [response.status, response.headers.get('Content-Range'),
                        Array.from(new Uint8Array(await response.arrayBuffer()).subarray(0, 4))])
                      .then(done).catch(() => done(null));
                """})
                assert result and result[0] == 206 and result[2] == [80, 75, 5, 6], result
                assert int(result[1].split("/")[-1]) > FILE_BYTES
            else:
                encoded = request(base + "/execute/async", {"args": [], "script": """
                    const done = arguments[0];
                    fetch(document.querySelector('#archive-link').href)
                      .then(response => response.blob())
                      .then(blob => {
                        const reader = new FileReader();
                        reader.onload = () => done(reader.result.split(',')[1]);
                        reader.onerror = () => done(null);
                        reader.readAsDataURL(blob);
                      }).catch(() => done(null));
                """})
                assert encoded, "ZIP blob unavailable"
                with zipfile.ZipFile(io.BytesIO(base64.b64decode(encoded))) as archive:
                    assert len(archive.namelist()) == prior_count + 1
                    assert archive.testzip() is None
                    assert archive.read("sample (2).bin") == b"another file with this name"
                    assert len(archive.read("sample.bin")) == FILE_BYTES
            js("setTimeout(() => document.querySelector('#clear-all').click(), 25)")

            def alert_open():
                try:
                    return request(base + "/alert/text")
                except HTTPError as error:
                    if error.code != 404:
                        raise
                    return None

            wait(alert_open, "Clear all confirmation did not open")
            request(base + "/alert/accept", {})
            wait(lambda: js("return document.querySelector('#downloads').hidden"), "Clear all did not hide downloads")
            assert js("return !document.querySelector('#archive-link').hasAttribute('href')")
            print("PASS: Download all produces a ZIP; Clear all removes downloads and the ZIP.")
        switch(host)
        wait(lambda: js("return document.querySelector('#activity-state').textContent.includes('Delivered')"), "No receipt")
        print("PASS: pairing, consent, multi-chunk transfer, byte comparison, and delivery receipt.")
        print(f"Delivery confirmed: {FILE_BYTES / 2**20:.1f} MiB in {elapsed:.3f}s ({FILE_BYTES / 2**20 / elapsed:.1f} MiB/s).")
        if DISCOVERY:
            assert "LAN" in js("return document.querySelector('#location-status').textContent")
            print("PASS: opt-in LAN discovery and connection with a nearby device.")
        if js("return window.isSecureContext"):
            switch(guest)
            initial_map = wait(lambda: js("return document.querySelector('#map-coast').getAttribute('d')"), "No coastlines")
            switch(host)
            js("""navigator.geolocation.getCurrentPosition = success =>
                    success({coords: {latitude: 35.21, longitude: 74.84}});
                  document.querySelector('#share-location').click();""")
            switch(guest)
            wait(lambda: js("return !document.querySelector('#map-peer').hasAttribute('hidden')"), "No peer pin")
            assert js("return document.querySelector('#map-coast').getAttribute('d')") != initial_map
            switch(host)
            js("document.querySelector('#share-location').click()")
            switch(guest)
            wait(lambda: js("return document.querySelector('#map-peer').hasAttribute('hidden')"), "Peer pin not cleared")
            assert js("return document.querySelector('#map-coast').getAttribute('d')") == initial_map
            print("PASS: coarse location pin is shared and removed across the link.")
    finally:
        with urlopen(Request(DRIVER + base, method="DELETE"), timeout=15):
            pass


if __name__ == "__main__":
    run()
