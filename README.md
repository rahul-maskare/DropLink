# DropLink

**DropLink** is a browser-to-browser, peer-to-peer (P2P) communication and file-transfer web application powered by WebRTC. It lets two or more devices connect directly to exchange unlimited-size files, relay live download links, chat, send voice notes, share real-time GPS locations, and make live voice or video calls—all without storing any data on a server.

---

## How It Works

1. **Peer Discovery & Handshake:**
   * When you open DropLink, your browser automatically registers a unique 6-character connection code and generates a scannable QR code.
   * A lightweight signaling server is used *only* for the initial handshake so two browsers can locate each other over the internet. Once matched, a direct encrypted WebRTC connection (`RTCPeerConnection`) is established between the devices.
2. **Direct Encrypted Data Channels:**
   * All files, text messages, voice notes, and location updates travel directly from device to device over WebRTC DataChannels. Nothing passes through or is saved on a backend server.
3. **Chunked Streaming & Back-Pressure:**
   * Files are sliced into `64 KB` chunks and transmitted with automatic buffer monitoring (`bufferedAmount` back-pressure) so transfers remain fast and stable without crashing browser memory.
   * On the receiving end, files larger than `500 MB` can stream straight to disk (in supported browsers like Chrome and Edge) or assemble in `8 MB` disk-backed Blobs, allowing unlimited file sizes.
4. **Live Link Relaying:**
   * When you share a direct file URL via the **Link** tab, your browser fetches the file as a live stream (`ReadableStream`) with `no-store` caching and pipes the binary chunks directly to the connected peer as they download. The original URL is never sent to the receiver, and the file is never saved on your device or any server.
5. **Real-Time Media Streams:**
   * Voice calls, video calls, and screen sharing use direct WebRTC `MediaStream` tracks with echo cancellation, noise suppression, live camera switching, and mid-call track replacement.

---

## Step-by-Step User Guide

### 1. Connecting Two Devices
You do not need to pick between "Send" or "Receive" modes—both devices get full two-way capabilities as soon as they connect:

1. **Open DropLink** on both devices.
2. **On Device A**, locate **Your code** (6-character code) or the **QR code** on the left panel. You can click **Copy code** or **Copy link** to share it.
3. **On Device B**, connect using any of these three methods:
   * **Enter Code:** Type or paste Device A's 6-character code (or full share link) into the **Join someone’s code** box and click **Connect**.
   * **Scan QR:** Click **Scan QR**, allow camera access, and point Device B's camera at Device A's QR code.
   * **Direct Link:** Open the copied share link (`?code=XXXXXX`) on Device B to connect automatically.
4. Once connected, the status badge turns green (**Connected**) and the workspace unlocks on both screens. If multiple devices are connected, use the **Send to** dropdown at the top of the workspace to choose which device you are interacting with.

---

### 2. Sending & Receiving Unlimited Files
Once connected, **both sides** can send and receive files at any time:

* **To Send Files:**
  1. Go to the **Files** tab.
  2. Drag and drop files into the dropzone, paste images/files from your clipboard (`Ctrl+V`), or use the buttons to **Add files**, **Add folder**, or **Take photo** (on mobile).
  3. The files appear under **Transfers** with a *Waiting for approval* status until the recipient accepts.
* **To Receive Files:**
  1. When someone sends files to you, an **Incoming requests** box appears showing the file name, size, and sender.
  2. Click **Accept** on individual files, **Decline** to reject, or click **Accept all** when 2 or more files arrive at once to approve the entire batch immediately.
  3. Watch real-time percentage, transferred size, and transfer speed (`MB/s`). Completed files download automatically (and images display a preview thumbnail).

---

### 3. Live Direct Download Link Relay
Share a downloadable file from the web directly to a connected peer without downloading it to your own device first and without exposing the source link:

1. Open the **Link** tab.
2. Paste a direct file download URL (`https://...`) into the **Direct download link** field.
3. *(Optional)* Enter a custom file name or expand **Link blocked? Use a CORS proxy** if the hosting website restricts cross-origin browser requests.
4. Click **Fetch and send**.
5. Once the connected peer clicks **Accept**, your browser streams the download live over WebRTC straight to their device. Keep the tab open until the progress bar finishes.

---

### 4. Chat, Text Snippets & Voice Notes
Open the **Chat** tab to message any connected device:

* **Text Messages:** Type a message and press `Enter` (or click **Send**). Messages show live `typing…` indicators along with single (`✓` sent) and double (`✓✓` delivered / blue `✓✓` read) status ticks.
* **Share as Text (Snippets):** Paste passwords, code blocks, or long links and click **Share as text** to send them inside a formatted box with a one-click **Copy** button for the recipient.
* **Voice Notes:** Click **Voice note** to record audio from your microphone (up to 2 minutes), then click **Stop and send** to drop an inline audio player into the chat.

---

### 5. Live Voice Calls, Video Calls & Location Sharing
Open the **Call** tab to start live calls or share your location:

1. **Permissions Check:** View the live status chips (**Microphone**, **Camera**, **Location**, **Notifications**) at the top of the tab, or click **Grant permissions** to allow them upfront.
2. **Voice & Video Calls:**
   * Click **Voice call** or **Video call** to ring the connected peer.
   * When an incoming call banner appears on the recipient's screen, they can click **Answer** or **Decline**.
   * During an active call, use the bottom control bar to **Mute / Unmute**, turn **Camera off / on**, **Flip camera** (front/back on mobile), **Share screen**, or **End call**. Call durations and missed calls are automatically logged in the chat thread.
3. **Location Sharing:**
   * Click **Share location** to send a one-time GPS pin with direct links to **OpenStreetMap** and **Google Maps**.
   * Click **Share live location** to stream real-time GPS updates every 5 seconds for 15 minutes (or until you click **Stop live location**).