# Sideband

Sideband pairs two browsers and sends a file over a direct WebRTC data channel. Either device can send. There is no account, file upload endpoint, database, or relay fallback.

## Run it

```sh
cd sideband
python3 server.py
```

Open `http://localhost:8000` on the laptop. For a quick same-Wi-Fi test, open `http://<laptop-LAN-IP>:8000` **on both devices** and allow TCP port 8000 through your laptop firewall if needed. Guest Wi-Fi may isolate devices, and some browser features (including clipboard access) require HTTPS; the app shows a selectable invite URL if clipboard access fails.

To enable **Nearby devices**, start Sideband with the actual private IPv4 subnet of your LAN, for example `python3 server.py --lan-cidr 192.168.1.0/24`. Open the laptop's LAN URL on both devices, stay on **Start a link**, and turn on **Show me nearby** on both. Either device can then select the other from the list. Leave LAN discovery disabled on a public or reverse-proxied instance: it uses the direct client IP, not forwarded headers. Pairing via link or code still works without discovery.

For remote use, run one Sideband server behind an HTTPS reverse proxy and open its **same public HTTPS URL** on both devices. Bind the backend to loopback with `python3 server.py --host 127.0.0.1` when the proxy is on the same machine. Run a single server instance because pairing state is in memory. Keep request limits and rate limiting in place at the proxy; the app's built-in attempt counter sees the proxy IP when one is used.

For a hosted deployment on Render, authorize this repository in the Render dashboard, then choose **New → Blueprint** and select the repository. `render.yaml` configures a free Python web service; Render supplies the port and HTTPS URL. Leave `SIDEBAND_LAN_CIDR` unset for public deployments. Free instances can sleep when idle, and restarting the instance resets active pairing codes.

## Send a file

1. On one device, start a link. Copy its invite or send the pairing code privately.
2. On the other device, open the invite and tap **Connect devices**, or open **Join a link** and enter the code.
3. Select multiple files or photos (or drop them together). The other device accepts each batch once. Completed items stay under **Received files** until cleared, and new transfers don't require clearing earlier ones. Keep both tabs open through delivery.
4. **Download all** packages all items in **Received files** into one ZIP on the receiving device. **Clear all** removes the received list and temporary archive, not any files you've already saved.

## How the network and privacy work

- The HTTP server serves the app and exchanges temporary WebRTC setup messages in RAM. A waiting code expires after ten minutes and admits one other browser. Treat the code or link as a secret; the app does not verify a person's identity.
- WebRTC can pick a LAN path when available. For different networks, STUN helps browsers discover direct paths. The default STUN service is `stun.l.google.com:19302`; set `SIDEBAND_STUN` to comma-separated `stun:` URLs, or to an empty value for LAN-only testing without STUN.
- A firewall or restrictive NAT can prevent a direct link. Sideband deliberately does not enable TURN or upload a copy as a fallback. The signaling server and STUN can see connection metadata, but they do not receive file names or file contents.
- WebRTC encrypts the data channel in transit. Use HTTPS and a trusted Sideband host for pairing; signaling is not an independent identity verification mechanism.
- Large files have no configured app size cap. Sideband uses browser-local storage (OPFS) when a batch won't fit in the receiver's memory budget; large single files can also be saved via the browser's save picker when supported. Disk-backed transfers require a secure context, compatible browser and free storage. **Download file** exports an OPFS copy, and **Clear** removes the temporary browser-local file. A browser crash can leave temporary site data behind; browser settings can clear it. Files in a batch travel one after another over the same direct connection.
- Transfers use buffered reads and refill the WebRTC send queue as it drains, with a cap on queued data. The displayed average measures delivery to the browser, not a download to disk. Actual speed is limited by the route, devices, and browser.
- **Share approximate location** uses the browser's permission prompt and requires a secure context (HTTPS, or localhost for testing). The browser rounds both coordinates to the nearest half-degree before sending them over the paired WebRTC channel. The signaling server never gets the pin. Stop sharing to remove the pin from both views; the app also clears pins on disconnect. The globe uses public-domain [Natural Earth coastlines](https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-coastline/), served locally.

## Browser smoke test

With Sideband running, start `geckodriver --port 4444` in another terminal and run `python3 tests/browser_smoke.py` from this directory. The test uses local Firefox to exercise pairing, receiver consent, a multi-chunk file, a byte-for-byte comparison, and the sender’s delivery receipt. It does not test two separate networks.

For a larger test, use `SIDEBAND_TEST_BYTES=33554432 python3 tests/browser_smoke.py`. Its delivery time includes local browser automation overhead and is not a Wi-Fi benchmark.

Use `SIDEBAND_TEST_BATCH=1 python3 tests/browser_smoke.py` to check batch acceptance, queued files and independent downloads.
Use `SIDEBAND_TEST_BULK=1 python3 tests/browser_smoke.py` to check the ZIP and **Clear all**.

The ZIP builder uses the locally served [zip.js 2.28.0](https://github.com/gildas-lormeau/zip.js) core bundle; its [license](public/vendor/zip-js.LICENSE) is included. Large ZIP files need supported disk-backed saving and space for the generated archive.
