"""Run against Sideband on :8000 and geckodriver on :4444."""

import json
import os
import time
from urllib.request import Request, urlopen

DRIVER = "http://localhost:4444"
APP = os.environ.get("SIDEBAND_TEST_URL", "http://localhost:8000").rstrip("/")
DISCOVERY = os.environ.get("SIDEBAND_TEST_DISCOVERY") == "1"
FILE_BYTES = int(os.environ.get("SIDEBAND_TEST_BYTES", "900000"))
LARGE = FILE_BYTES > 256 * 1024 * 1024
BATCH = os.environ.get("SIDEBAND_TEST_BATCH") == "1"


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
