# Stereo Fixer

A Firefox extension for the occasional video whose audio only comes out of one
speaker. Open the popup, look at the meters, click one button.

It is deliberately a *when-it-happens* tool. Nothing is saved, nothing is applied
automatically, and every page load starts clean. It does not touch a page's audio
until you open the popup on that page.

![The popup on a video whose right channel is dead: L -> Both is fixing it](docs/images/fixing.webp)

## Install

1. Go to `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on...**
3. Pick `manifest.json` from this folder

The Stereo Fixer button appears in the toolbar. Temporary add-ons are removed when
Firefox restarts - see below to make it stick.

### Making it permanent

Firefox will not install an unsigned extension in a normal build. Two ways around it:

- **Sign it (free).** Zip the contents of this folder (the files at the top level,
  not the folder itself), then upload the zip at
  <https://addons.mozilla.org/developers/> as an **unlisted / self-distributed**
  add-on. You get a signed `.xpi` back, which installs permanently and is not
  published to anyone else.
- **Use a build that allows unsigned add-ons.** Firefox Developer Edition, Nightly,
  or an unbranded build, with `xpinstall.signatures.required` set to `false` in
  `about:config`.

## Using it

Open the popup while the problem video is playing.

- **L / R meters** show the *source* levels, before any fix is applied. A channel
  that stays quiet while the video plays is labelled **silent** - that is your
  answer about which side is broken.
- **Auto-fix** listens for 1.5 seconds and picks the right mode on its own.
- Or choose a mode by hand:

| Mode | What it does |
| --- | --- |
| **Stereo** | Off. The original audio, untouched. |
| **Mono** | Sums both channels into both speakers. Always safe, but costs 6 dB on one-sided audio. |
| **L -> Both** | Copies the left channel to both speakers at full volume. The real fix for a dead right channel. |
| **R -> Both** | The same for a dead left channel. |
| **Swap** | Trades the two channels. |

- **Balance** shifts the result left or right. Double-click to re-centre.
- **Boost** is 50-400%. A limiter sits after it, so turning it up cannot produce
  hard clipping. Double-click to return to 100%.
- **Auto-reset when the video changes** (on by default) drops back to Stereo when a
  new video loads, so a fix meant for one clip does not follow you to the next.

Closing the popup never undoes a fix. Reloading the page does.

![A healthy video: both meters move and Auto-fix says nothing looks broken](docs/images/healthy.webp)

## Limits worth knowing

- **DRM video cannot be processed at all.** Netflix, Prime Video, Disney+ and
  anything else using EME are off limits to every extension - Firefox does not allow
  it. The popup says so instead of silently failing.
- **Cross-origin media without CORS headers** would go silent if processed, so the
  popup warns and makes you opt in. If you do and the tab goes quiet, reload it.

  ![The opt-in warning for cross-origin media](docs/images/cors-warning.webp)

- A genuinely 1-channel (mono) audio track reads as "R silent" on the meters,
  because the channel splitter treats channels discretely. Mono or L -> Both still
  fixes it correctly.
- A `<video>` element can only be routed through Web Audio once, ever. If a site has
  already done that itself, this extension cannot attach to it.
- If you just want *everything* summed to mono system-wide, Windows has it built in:
  **Settings -> Accessibility -> Audio -> Mono audio**. No extension needed.

## Testing

Open `test/test.html` in Firefox. It generates five clips in the page - left-only,
right-only, healthy stereo, lopsided, and a left-only `<video>` - as same-origin
blobs, so you can confirm every mode against audio whose contents you already know.

## How it works

`AudioContext.createMediaElementSource()` takes over the element's output, then a
channel splitter feeds a four-gain matrix into a channel merger:

```
video -> source -> splitter ---- ch0 --+-- gLL --+
                             |         +-- gLR --|--> merger -> boost -> limiter -> out
                             ---- ch1 --+-- gRL --+
                                        +-- gRR --+
```

Each mode is just four gain values. The analysers tap the splitter outputs rather
than the merged result, so the meters keep reporting what the *source* looks like
even after a fix is applied.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | MV2, one content script, one popup, no background script |
| `content/fixer.js` | Audio graph, element discovery, metering, auto-detect |
| `popup/` | The panel |
| `test/test.html` | Self-contained test bench |
