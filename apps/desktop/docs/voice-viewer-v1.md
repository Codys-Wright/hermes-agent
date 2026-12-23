# Local voice viewer v1 (Linux)

Enable **Share voice with local apps** in Desktop. Connect a Unix stream to `${HERMES_VOICE_RUNTIME:-$XDG_RUNTIME_DIR}/hermes/voice-ro.sock` using Desktop's runtime base (the lab uses the Plasma runtime). Send **nothing**, not even subscribe. Never fall back to `voice-v1.sock`: that is the single Loft controller, with its existing protocol. Up to four viewers. Any input closes that viewer; a backpressured viewer skips frames and is dropped if still blocked after one second.

Read UTF-8 JSON lines, up to 1 MiB including LF. Buffer split lines, handle multiple lines per read. Ignore unknown keys and types. One snapshot when available, then full replacements on change and periodic refresh (5 s heartbeat when state exists). Sequence numbers may skip; reset on reconnect. Clear text and meters on EOF, lock or stale connection; retry with backoff. Same-user access (0700 directory, 0600 socket), not app authentication: another app as the same user could also seek the controller slot. Treat text as private, render as plain text, never log, persist or forward frames.

```jsonl
{"mode":"conversation","state":"listening","active":true,"mic":true,"muted":false,"voice":true,"thread":true,"agent":"Atlas","transcript":"Find the","reply":"","tool":"","error":"","engine":"voice-chat","v":1,"type":"snapshot","seq":3}
{"v":1,"type":"levels","mic":0.61,"assistant":0}
```

- Snapshot `mic` is a boolean. `ptt` means Ready, `conversation` Talk, `off` Off. `active` tracks the call, not the task: `working` and a finished `result` may outlive it. `agent`, `engine`, `wakeArmed`, `notice`, `busy`, `result` and `working` can be absent. Replace `transcript` (latest 4096 JS characters) rather than appending. GPT-Live (`gpt-live`) can show provider input deltas. Voice Chat (`voice-chat`) needs streaming or preview recognition for partials; batch recognition gives only a final. No word timing guarantee. `reply` is written text, not time-aligned audio.
- Separate levels at about 40 ms intervals during calls only. Each value is a display amplitude from 0 to 1, not PCM or calibrated dB. `null` means unavailable, e.g. playback without an analyser. Muted/closed mic and disabled output give zero. Reset meters when inactive or samples stop. No new microphone is opened.

Replay `voice-viewer-v1.ndjson` in order, e.g. one line every 40 ms. Real socket framing, invented words and levels, no original timing or real conversation data.
