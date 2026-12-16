# iPad (new device, setup assistant via KVM) — 2026-12-12/13

## What works
- HDMI capture: portrait iPad, pillarboxed in 1920x1080 frame, UI area x=555..1365
  (810 wide, full height 1080). Absolute pointer maps to the UI area with
  --screen 810x1080; verified sub-row accuracy (cursor lands on the intended row).
- Keyboard: enter advances Hello -> language list; power (single press) wakes
  display; keepalive active. Screen sleep RESTARTS the wizard to Hello (new-device
  behavior) — keep the display awake or the whole flow resets.

## Hard blocker: button events never become touches
Five click patterns tested on the language list (English row):
fast combo, 0.15/0.18s paced double, 300ms single hold, text-side, chevron-side,
multi-frame 125Hz "natural" emulation, and touch-shaped down-hold-up. Result:
hover highlight only, zero activations. Same scripts register fine on macOS
(loginwindow click) and Linux (GDM). Conclusion: iPadOS ignores mouse-button
reports from our boot-protocol absolute mouse (0x02 collection, protocol/subclass
attrs 0) — movement is honored, presses are dropped. iOS/iPadOS expects either a
digitizer/touchscreen HID collection (multi-touch 2.0) or a standard RELATIVE
mouse; absolute positioning alone isn't enough for activation.
- iPhone Wi-Fi-join 0-dots failure (2026-12-11) is very likely the same root cause.

## Fix candidates (next session)
1. Relative mouse mode on hidg1 (descriptor edit: LOGICAL_MIN -127..127 REL) —
   standard mice DO tap in iPadOS; absolute positioning lost but home-then-nudge
   works (pikvm uses this trick? verify).
2. Add a third HID function: HID-touchscreen (Win8 digitizer descriptor,
   multi-touch 2.0, single-contact tap = cleanest product answer).
3. Check usb_devices quirk: protocol/subclass node values read 0; the
   descriptor declares boot mouse subclass 1 — write subclass/protocol attrs
   and/or SET_IDLE handling may matter for Apple hosts (test cheap first).

## Artifacts
- scripts on Pi: /home/kvm/ble-kvm-scripts/ipad-touch.py (scaffolding, ready
  for a digitizer function)

## Digitizer layout results (2026-12-13, LAYOUT=touch)

- Implemented as an exclusive layout switch in setup-gadget.sh (LAYOUT=mouse|touch),
  NOT an added interface — per-device adaptor design confirmed as the right shape
  (owner: "知道裝置之後使用對應的介面"). gadget-layout.sh persists the choice
  (gadget-layout.conf, read by boot-attach) + rebinds UDC = USB replug without
  touching cables. gadget-touchtest.sh sends [id3][tip][X16][Y16] taps/swipes.
- Touch events DO register on iPadOS: 800ms press produced the row-press highlight
  (absolute mouse never did that).
- BUT tap->activation never completes on Setup Assistant rows. Tried: 120/150/160/200/
  300ms holds, 800ms, jitter, down-drift-while-still-reporting-down, release with
  trailing up, taps at three rows. Screen unchanged in all cases; 5-tap even fired
  (or tried to) the five-taps accessibility gesture.
- Hypothesis for next session (NOT yet tested): descriptor lacks Usages Contact
  Count (0x54) / Confidence (0x47) / Contact ID (0x51). iOS's touch pipeline may
  require Contact-Count semantics before it classifies a gesture (press = down,
  tap = needs proper up-delivery). PiKVM's working hid_touchscreen descriptor is
  the reference — copy its exact field set. Also worth one control: same tap on
  iPad home screen springboard once set up (Setup Assistant may be hardened).
- Current layout left at TOUCH (gadget-layout.conf) — revert with
  `sudo gadget-layout.sh mouse` before working Mac/Spark again.
- Status: iPad still at "Select Your Country or Region" (region row press-highlights
  but will not activate). Init completion pending descriptor fix or human taps.

## glassbox/JetKVM reference findings (2026-12-13, from yoyicue/glassbox + jetkvm/kvm)

- jetkvm absolute mouse = SAME descriptor family as ours BUT: protocol=2,
  no_out_endpoint=1, wheel split to Report ID 2 (ours: wheel inline, proto 0).
  PicoKVM drives iPad taps successfully with this.
- glassbox iPad recipe (matrix-validated): 20x hover frames -> 2x down 100ms
  -> up -> idle. Also: iPhone=AssistiveTouch-gated; iPad=native pointer but
  wheel needs a one-time "activation" = UDC unbind/rebind bounce.
- My digitizer iterations: tip-only+ID3 -> press registers, no tap; ESP32 set
  no-ID -> nothing; ESP32 set +ID4 -> press highlight, no tap.

## Experiment interrupted — needs physical check

After switching back to mouse layout, capture = NO HDMI SIGNAL for 2+ min
(active width 0), UDC fine, power-key presses (x3, single short each) + shift
wakes produced nothing. Likely the iPad went to sleep AND iPadOS suspended the
USB host (iPhone did exactly this: HDMI dies when display sleeps; power-key
HID can't wake a suspended host — chicken/egg). Other possibility: power key
double-registered -> Apple Pay-style screen, or hub dropped.

NEXT WHEN BACK:
1. Physical check (user): screen state? Auto-Lock=Never, sleep=Never on this
   iPad BEFORE more testing (runbook trap #3 — skipped this session).
2. Re-run the glassbox-recipe tap (hover 1s -> down 2x100ms -> up, mouse
   layout) on the Taiwan row — one variable changed vs my earlier attempts
   (protocol=2 + no_out_endpoint + separate wheel ID may be what Apple hosts
   require for button->tap translation).
3. If it works: adopt jetkvm-exact descriptor for mouse layout (keeps Mac/Spark
   behavior — they took the old one fine — verify) and wire per-profile LAYOUT
   into the daemon; digitizer becomes plan B.

## JetKVM-descriptor experiment + latched-press discovery (2026-12-13 late)

- gadget-jetkvm.sh (one-off, NOT committed to layouts): JetKVM-exact abs mouse
  (protocol=2, no_out_endpoint=1, ID1=[btn+X16+Y16], ID2=wheel). Bug in first build:
  I set report_length=7 (JetKVM uses 6) -> extra byte per report; corrected and retested.
- KEY OBSERVATION: "Not Now" button stayed pink-highlighted AFTER cursor moved away ->
  iPadOS latched the PRESS but never honored release -> matches all digitizer attempts:
  DOWN registers, UP never completes. Consistent story: without AssistiveTouch, Apple
  hosts treat external-pointer button transitions as non-touch.
- Pointer-space oddity: after rebind, cursor appeared top-left of sidebar though report
  targeted row center -> absolute mapping on this iPad may not be what --screen 810x1080
  assumed after re-enumeration; needs re-verification when back in mouse layout.
- Industry answer found (NanoKVM Go wiki + glassbox docs): Apple devices require
  ASSISTIVE TOUCH ENABLED for KVM mouse clicks to work. Requested owner enable, plus
  AT-on-triple-click-side-button so HID power-key can toggle it remotely in future.
- iPad state now: wizard DONE by owner (English, Waterlabs_admin, Auto-Lock=Never),
  Settings open with "Finish Setting Up iPad" alert pending -> good stable test bed.

## BREAKTHROUGH — KVM clicks work on iPadOS (2026-12-13 07:52, verified sequence)

CONFIRMED RECIPE (QEMU-style absolute mouse, unchanged descriptor, AT=ON):
  12 hover frames @80ms on target -> button down 150ms -> up -> wait.
PROVEN ACTIVATIONS (all vision-verified state changes):
  - Settings ROW tap -> subpage navigation (Idle Opacity; Sign in Manually)
  - modal back chevron -> sheet step back
  - bottom-edge swipe-up -> HOME SCREEN (full-screen system gesture!)
  - DOCK ICON TAP -> Safari launched (start page)
REQUIRED, discovered the hard way:
  1. AssistiveTouch ON (settings-level prerequisite; explains every earlier failure)
  2. Auto-Lock=Never (sleep kills USB host + HDMI; unrecoverable remotely)
  3. Pointer SYNC: after rebind/re-plug, iPadOS cursor ignores motion until the
     first report lands near its VISIBLE position. Flow: capture -> locate cursor
     -> first move = cursor pos -> subsequent moves are exact.
  4. Target coords must be +-15px: fresh capture + crop-measured coordinates, not
     stale reads (dock 740 missed, 708 hit).
CAUTIONS:
  - Experimental jetkvm protocol=2 build caused a 24-cycle USB re-enumeration storm;
    do not ship it. QEMU-style 6-byte descriptor is the winner.
  - Phantom /dev/hidg nodes (major=0) after rapid teardown/rebuild -> writes go
    nowhere silently. Verify major is 236 before testing; else restart the Pi.
VERDICT: iPad setup-assistant via KVM = FEASIBLE end-to-end (Hello->Enter keyboard;
lists/rows/buttons = touch recipe above). iPhone: same prerequisite expected (AT on).
