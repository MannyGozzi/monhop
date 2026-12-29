# Changelog

All notable changes to MonHop are recorded here. The format follows Keep a Changelog and versions follow semantic versioning.

## [Unreleased]

## [0.2.27] - 2026-12-28

### Fixed

- Two computers no longer get stuck on Connecting when the other computer could not save this one's new address, for example because its disk was full, and then restarted. A computer that waits now repeats its address about every 5 minutes, so the two find each other again without pairing again.
- When another Wi-Fi network happens to give your computer the same address it has at home, MonHop no longer sends its "I'm here" message to that network, where the other computer's address may belong to a stranger's device. It also no longer mistakes that network for yours, which could stop it from following a new address once you were back home. If you replaced or renamed your own router, sharing still connects as before.
- A disk problem while your computer's address changes no longer means pairing again. If MonHop could not save a new address, or your computer returned to an earlier one, MonHop could lose track of which network it was on and stop following it. It now remembers the network and tries saving again.

## [0.2.26] - 2026-12-28

### Fixed

- Two computers no longer stay stuck on Connecting after one of them gets a new address on the network, for example when you take a laptop somewhere else and come back. MonHop already told the other computer about the new address, but if that computer was off at the time, the message was forgotten the next time sharing restarted, and neither could find the other until you paired again. MonHop now remembers which computers have connected at the current address and keeps telling the rest until they do. Computers that are already stuck reconnect by themselves once the one whose address changed has this version.
- Sharing no longer stops when the PC's disk is very busy, such as during a large game download. MonHop waited for each line of its log file to be saved, and a slow disk could hold up the mouse and keyboard long enough to end the session. The log is now written separately.

## [0.2.25] - 2026-12-15

### Changed

- Crossing to the other computer takes a shorter push. Pushing the pointer against a shared edge now crosses after 150 units of movement instead of 250, about 40 percent less. Pushes that used to stop just short now cross, and a light bump against the edge still stays on the same screen. The computer whose mouse or trackpad you use needs this version.

### Fixed

- The pointer no longer seems stuck on the Mac when you come back with the PC's mouse, when one monitor is cabled to both computers. Such a monitor can report a different model number on each of its inputs, so MonHop treated its two inputs as two monitors and could put the PC's pointer on the input that was showing the Mac. MonHop now recognizes the monitor by its maker, serial number and name. If you arranged your screens in an earlier version, open Arrange once and choose which computer that monitor shows.
- A Windows key no longer stays held after a keyboard shortcut from another app, such as a dictation app's Ctrl + Windows hotkey. Some apps swallow the key's release and send their own copy, and MonHop ignored that copy, so it kept the Windows key down for the rest of the session. On a Mac that key acts as Control, so every left click became a right click and typed keys became Control shortcuts, and back on the PC typed keys became Windows shortcuts. MonHop now treats another app's release as the key coming up, as Windows does. Only the Windows PC needs this version.
- Saving an arrangement under a name that already exists now replaces it only when you choose Replace. A save made while the saved list was still loading could replace an arrangement you could not see.
- Choosing which computer a shared monitor shows no longer brings back a display you had taken out of the arrangement.
- Pairing now runs only on the network shown on screen. After switching networks, Show code and Enter code could still start on the previous one.
- Dragging a computer in Arrange no longer jumps back when a status update arrives during the drag, and Delete and Load in the Saved menu act on the right arrangement when two sets of computers use the same name.
- Animations in Arrange, the Saved menu, computer labels and buttons now carry on from where they are when something interrupts them, instead of jumping or starting over, and turning on Reduce motion finishes any animation that is running. The window also does less work per frame while dragging and while it updates in the background.
- Keyboard focus stays on the control you were using when the window refreshes, and a menu opened from the keyboard moves focus into it.
- A group of three computers can now open Arrange the first time, and Apply, Load and Delete work for it. Apply says how many connected computers receive the layout, and one that is offline gets it when it connects.

### Security

- Updated serde_json to 1.0.157, the library that reads MonHop's saved settings and arrangement records, to fix a stack overflow on deeply nested input and two input-checking gaps (RUSTSEC-2026-0650, RUSTSEC-2026-0649, RUSTSEC-2026-0659).

## [0.2.24] - 2026-11-26

### Fixed

- Sharing now carries on when a Mac rejoins the same Wi-Fi network, such as when it moves to the router's faster band. The rejoin takes the Mac's Wi-Fi away for about a second, and sharing used to end and take about five seconds to reconnect. Now sharing pauses for that second and continues, as long as the Mac comes back on the same network at the same address. Moving to another network still ends sharing. A Windows PC that rejoins Wi-Fi still reconnects, because Windows takes longer to come back than sharing can wait.

### Security

- Updated cookie to 0.18.3 and url to 2.5.9, libraries under the app window and the update check, to fix private cookie nonces that could repeat after a fork and a crash on deeply nested blob addresses (RUSTSEC-2026-0594, RUSTSEC-2026-0592).

## [0.2.23] - 2026-11-17

### Fixed

- Sharing no longer goes dead when Wi-Fi stops carrying high-priority traffic. MonHop asks Wi-Fi to send its updates ahead of other traffic, and some routers stop delivering that kind of traffic to a computer after it moves to another access point, while everything else keeps working. Sharing then dropped and could not reconnect for hours. Now MonHop connects at normal priority, uses high priority only while it gets through, and drops back to normal priority the moment the other computer stops answering. Both computers need this version.
- Sharing now recovers on its own when a router keeps a broken route between the two computers. Some routers hold on to a bad route after a computer moves to another access point, and MonHop's retries every few seconds kept that route alive, so they never got through. Now a computer that gets no answer for 30 seconds stops trying for two minutes, which lets the router forget the route, then tries again. If the other computer comes back during those two minutes, sharing can take up to two minutes longer to reconnect.
- Switching a computer back on after this computer's network address changed while sharing was paused no longer needs pairing again. MonHop treated the new address as a different network, so the other computer kept trying the old one. Now it follows the same Wi-Fi or Ethernet adapter to its new address and lets the other computer know, as it already did while sharing was on.

### Security

- Updated quinn-proto to 0.11.19 and quinn-udp to 0.5.16, the network protocol libraries under sharing, to fix a stream limit bypass, a crash on an oversized retry token, and a receive loop that could spin (RUSTSEC-2026-0523, RUSTSEC-2026-0524, RUSTSEC-2026-0538).

## [0.2.22] - 2026-11-09

### Changed

- The note about Wi-Fi pausing about twice a second now names Handoff as well as Universal Control, and shows even when Universal Control is off. Two Macs on the same account can keep a Mac's radio leaving your network for about 75 ms every half second over Handoff, which a faster router can't fix.

### Fixed

- The arrangement screen no longer gets stuck saying sharing is paused while sharing is actually running. When Arrange could not start, the screen stayed up until you pressed Cancel. It now goes back to the normal view and shows why.

## [0.2.21] - 2026-11-08

### Added

- On a Mac sharing over Wi-Fi, the other computer's card now says when Universal Control is the likely reason Wi-Fi keeps pausing, and names the switch to turn off in System Settings. Universal Control can make a Mac's Wi-Fi leave its channel for a moment about twice a second, which freezes the pointer each time. The note appears only when the pauses keep a regular beat and Universal Control is on, and leaves within a few seconds of turning it off.

### Changed

- The note on a computer's card that says the connection looks unstable now mentions slower pointer updates only when MonHop is actually sending them less often.

### Fixed

- Brief, regular Wi-Fi pauses no longer slow the pointer. On a Mac whose Wi-Fi pauses for a moment about twice a second, MonHop used to send pointer updates as little as 125 times a second almost all the time, which looked choppy on a 120 Hz display and did nothing for the pauses. MonHop now lowers the rate only when a large share of updates are really arriving late.

## [0.2.20] - 2026-11-05

### Changed

- Smoother motion on the arrangement screens. Done fades out after Apply instead of vanishing. The display area glides when the bottom bar changes height. The error line under the status fades in and out. Menus glide when they flip above or below a display. Changing labels no longer changes a button's width. With reduced motion turned on, every change is still instant.

### Fixed

- Sharing now reconnects on its own when a computer's network address changes on the same network. A Mac on Wi-Fi can get a new address when macOS changes its private Wi-Fi address, and before, both computers kept trying the old address until you paired them again. Now the computer follows its own Wi-Fi or Ethernet adapter to the new address and lets the other computer know. The other computer connects back and uses the new address only after it confirms this is the same paired computer, and the pairing keeps the same identity. Both computers need this version.
- A computer that cannot connect now says why instead of showing Connecting forever. Its card reads Needs attention when this computer's selected adapter is off or unplugged, or when its address changed in a way MonHop does not follow, such as joining another network. That card names both addresses and asks you to pair again. It reads Not answering when the other computer has not answered for 2 minutes.
- On the arrangement screen right after pairing, the buttons under the displays and the menu that opens when you click a display work again. Before, every click was undone at once.

## [0.2.19] - 2026-11-04

### Added

- A note on a connected computer's card when the connection keeps having trouble for 2 seconds. A computer sharing over Wi-Fi says Wi-Fi looks unstable, and a wired one says the connection to the other computer looks unstable. One brief hiccup does not show the note. It leaves once the trouble stops, and the AirDrop warning shows instead when both apply.

### Changed

- A Windows mouse controlling another computer now sends its movement at the mouse's own rate instead of about 125 updates a second. Windows slows the input MonHop used to read while MonHop is in the background, so MonHop now sends each movement as it happens and corrects it from that slower input. No Windows setting changes. Pushing against a screen edge to come back now counts on-screen distance, as a Mac mouse already does, so a slow push takes a little more hand travel.
- Pointer updates now adapt to the connection. A healthy connection sends every movement as it happens, a degraded one sends up to 250 updates a second, and a bad one up to 125. One brief hiccup leaves the rate alone, and the rate steps back up after 2 clean seconds. Clicks and keys are never held back, and the pointer always ends up in the same place.

## [0.2.18] - 2026-11-03

### Added

- Use Command as Ctrl on Windows: a new switch on a Mac's Keyboard settings page, off by default. With it on, a Mac keyboard controlling a Windows PC types Command+C, Command+V, Command+Z and other Command shortcuts as the PC's Ctrl shortcuts, and the Mac's Control key becomes the Windows key. Command+Tab switches apps, Control+Tab still switches tabs, Option+Left, Option+Right and Option+Delete move and delete by word, and Control+Option+0 still dims the PC. The Keyboard page now appears on both computers with both switches side by side: each computer sets the switch for its own keyboard, and the other row names the computer to change it on. Both computers need this version for the new switch.

### Fixed

- MonHop on a Mac no longer crashes when a display flickers, connects or disconnects just as sharing stops or starts. Before, it quit and stayed closed until you opened it again.
- A display that drops out and comes back within 3 seconds, such as a monitor connected to both computers that briefly switches inputs, no longer ends sharing on either computer. A change that lasts still updates the layout as before, about 3 seconds after it happens.
- When Wi-Fi comes back after a dropout, sharing now picks up again within a few hundredths of a second. Before, it waited up to 1.5 seconds longer, so dropouts of about 3.5 seconds or more ended sharing.
- A busy Mac no longer ends sharing because one network check was slow to answer. MonHop now reads the network at least three times over 3 seconds before it gives up on an unanswered check, and a real network change still ends sharing at once.

## [0.2.17] - 2026-10-28

### Added

- On a Mac sharing over Wi-Fi, the other computer's card now warns when AirDrop is set to Everyone. That setting pauses the Mac's Wi-Fi for tens of milliseconds a few times a second, so the pointer stutters, and MonHop cannot work around it. The warning names the fix, setting AirDrop to Contacts Only in Control Center or using a cable, and it goes away a few seconds after AirDrop changes.

## [0.2.16] - 2026-10-27

### Added

- A Pointer speed slider in Settings sets how fast this computer's mouse moves the pointer on the computers it controls, from half to twice the speed. It is under Mouse on Windows and under Mouse and trackpad on a Mac. Each computer sets its own mouse, and each computer's page names where to change the mouse of every computer that controls it.

### Changed

- A Windows mouse now moves the pointer on another computer the way it moves on Windows, following the PC's pointer speed and Enhance pointer precision settings. Before, it moved at one flat speed that felt slow and unaccelerated, and half as fast again on a Mac's Retina display. A Mac's pointer on another computer is unchanged. Only the computer the mouse is plugged into needs this version.

## [0.2.15] - 2026-10-27

### Fixed

- On a Mac, the notch island no longer appears as a black bar in the middle of the screen. macOS sometimes moves it when displays come and go, such as when you open the lid with an external display attached, and it now goes straight back to the notch.
- Pausing or resuming sharing now morphs the toolbar button between Pause sharing and Resume, gliding to its new width and color instead of snapping, and it no longer flickers while the change is applied.
- Opening and closing Arrange is smoother. The arrangement no longer redraws on every frame while the Apply bar slides in, scrollbars no longer flicker at its edges, and displays you drop now spring into place on a Mac as they do on Windows. Arrange also starts drawing sooner after you click it.
- Right Shift on a Windows keyboard controlling a Mac now shifts. It was ignored there and pressed Shift on Windows instead, so only Left Shift worked.
- Sharing no longer drops on a healthy network when a network check briefly can't read the adapter, or when Windows reports routine Wi-Fi activity. Such a check now reads again for up to a second, and a real change, such as a lost link or a new address, still stops sharing at once.
- Sharing no longer drops when Wi-Fi stalls for a moment while you move the mouse quickly. A stall shorter than about 0.4 s now only delays input, a longer one brings the pointer home until the link recovers, and only an outage of several seconds ends the connection. Both computers need this version.

### Security

- Updated tokio, the networking runtime under sharing, to 1.53.3 to fix a soundness bug in how it registers file handles with the system (RUSTSEC-2026-0386).

## [0.2.14] - 2026-10-22

### Added

- A Show clipboard copies switch under Notch island in Settings puts a short note beside the notch when something you copied moves to or from another computer. It is off until you turn it on.

### Changed

- Click anywhere on the arrangement to start arranging. Pointing at it lights the displays up and shows a short Click to arrange hint, and the Arrange button in its top right corner is gone.
- Settings is split into pages you pick from a list beside them: Sharing, Clipboard, Screen dimming, Mouse and trackpad on a Mac or Keyboard on Windows, General, Updates and About. Each page groups its controls under short headings, the keys that take your keyboard and mouse back are drawn as keys on the Sharing page, and About leads with the version. In a narrow window the list runs across the top. The Clipboard settings link beside a computer opens the Clipboard page.
- The notch island now only shows what is happening with your connections: a computer connecting, connected, reconnecting, waiting for an answer, or dropped. Pointing at the notch no longer opens sharing, dimming and clipboard controls, and the island no longer takes clicks near the notch. Dimming, update-ready and which computer has the pointer no longer show there.

### Fixed

- Moving a Mac's trackpad or mouse while it controls another computer no longer moves the Mac's own cursor too. The Mac cursor stays where you left it, as the Windows cursor already does when a Windows mouse controls a Mac.
- A middle click from a Windows mouse on a Mac is now just a middle click: it opens links in new tabs and closes tabs without starting autoscroll or swallowing your next click. Hold the middle button and move to autoscroll.
- Pressing Print Screen, Scroll Lock, the Menu key or another key a Mac lacks on a Windows keyboard controlling a Mac no longer stops sharing. Print Screen, Scroll Lock and Pause type F13, F14 and F15 there, and keys the Mac cannot type are ignored. A Mac key Windows cannot type, such as the keypad's equals key, is ignored the same way.
- On Windows, a display on the arrangement no longer flashes dark for a moment when you point at it while arranging.

## [0.2.13] - 2026-10-19

### Added

- The arrangement shows whether sharing is running. When it starts, each crossing between displays lights up outward from its handle with a pulse, and a soft glow rises under the displays. When sharing pauses or stops, the crossings fade back to grey.
- While arranging, clicking a display opens its computer's displays right beside it, each with a switch for whether it is in use. The display you clicked is highlighted in the list and outlined on the arrangement.

### Changed

- One button at the top of the window starts, pauses and resumes sharing. It stands out while sharing is off or paused. A computer's own switch now appears only when two or more computers are paired, where it picks which of them share.
- Arrange floats over the top right corner of the arrangement instead of sitting in the toolbar.
- While MonHop connects to the other computer to arrange, its card shows that computer's icon with rings pulsing outward and a light running along the card's edge, in place of a spinner.
- Displays in use and Saved arrangements now float over the arrangement instead of squeezing it from below.
- Each saved arrangement shows a small drawing of how it lays the displays out, and clicking one loads it. Overwrite and Delete appear when you point at it, and Delete asks once more in place before it removes anything. Typing a name that is already saved turns Save into Replace.

### Fixed

- The tooltip on the refresh button beside Computers no longer slips under the computer list when you click the button.

## [0.2.12] - 2026-10-18

### Added

- The mouse's back and forward buttons and a two-finger swipe left or right step back and forward through what you selected in MonHop's window, such as from Settings back to a computer.

### Changed

- MonHop's window is redesigned around one surface instead of the Home, Set up and Settings pages. A sidebar lists this computer, each paired computer with its own connection state, Add a computer and Settings. The middle shows your displays as one arrangement, and the right side shows whatever you select. Getting this computer ready, pairing a new computer, arranging displays and choosing who controls whom all happen in place, without switching pages.
- Arranging displays has its own Arrange mode with a bar for Apply, saved arrangements and the displays in use. Sharing still pauses while you arrange and resumes when you apply. Leaving without applying says Discard changes when you moved something.
- Each computer now has one switch to share with it, in place of the separate sharing buttons on Home and Set up.
- Clipboard, screen dimming, mouse and trackpad, keyboard, updates, startup, the notch island, appearance and diagnostics now all live in Settings. Start at login appears only there.
- The window shows how to take your keyboard and mouse back at any time: hold both Control keys and Esc for two seconds.
- The window opens larger, at 1180 by 760, and still works down to its smallest size, where the details slide over the arrangement.

### Fixed

- On a Mac, MonHop could start a second copy of itself when it first registered to start at login, with its own menu bar icon, that kept trying to connect in the background. Only one copy now runs at a time.

## [0.2.11] - 2026-10-17

### Fixed

- A computer that joins or leaves while the notch island is open now fades in or out in its own row instead of sliding toward the notch.
- The notch island's status dot changes color smoothly when the status changes, and the status text no longer jumps to its new color when the status changes twice in quick succession.
- The notch island now closes when a row disappears while you hold its switch with the pointer already outside, instead of staying open until the pointer passes over it again.
- An automatic update check no longer cuts off the other computer while it is in the middle of connecting, so sharing resumes on time instead of a few seconds late.

## [0.2.10] - 2026-10-17

### Changed

- The notch island now opens like macOS does. Its rows come into focus one after another from a soft blur, its content blurs away before it closes, and status changes cross through a light blur instead of popping. When the rows change while it is open, rows that stay glide into place instead of the whole island redrawing.

### Fixed

- Automatic updates now arrive when you share all the time. Before, a scheduled check only ran when sharing happened to let go of the network, which a working setup almost never does, and a missed check waited six hours. Now MonHop looks every minute for a moment when no computer is connected: while sharing is paused, no computer is switched on, or the other computer has not answered for two minutes. It never checks while a computer is connected. Time the computer slept counts toward the six hours, and a check that fails, such as one at login before Wi-Fi is up, is tried again after 30 minutes.
- Check now and Restart to update work while MonHop is still waiting for the other computer, instead of asking you to pause sharing first. Sharing resumes a moment later.

## [0.2.9] - 2026-10-17

### Added

- A notch island on Macs with a camera notch. MonHop's status sits around the camera. Connections, dimming and clipboard transfers show beside it, and pointing at it opens sharing, dimming and clipboard controls without taking focus from the app you are in. It is on by default and can be turned off in Settings. It shows only while the notched display is in use, so a closed laptop on an external display or a Mac without a notch shows nothing and has no setting for it. Windows is unchanged.

### Changed

- The window's motion stays continuous while MonHop updates it. The refresh icon, header pill, update progress, Login Items row, pairing steps and confirm buttons glide instead of jumping, and with Reduce Motion on every change is instant.

### Fixed

- The Mac window no longer reopens blank after macOS ends its page to save memory; the page reloads.
- Start MonHop when you log in now works on a Mac. macOS reports a login item that was never registered as "not found", and MonHop read that as already registered, so it never registered one. If the switch is on, turn it off and on once after updating.
- Pairing again with a computer you already paired keeps its sharing switch as you left it. Before, pairing again switched a computer you had turned off back on and started sharing with it.
- When macOS's Local Network privacy setting blocks MonHop, a failed pairing on a Mac now says so and points to System Settings, instead of blaming the code or the network.

### Security

- The TLS library behind sharing and update checks is updated to rustls 0.23.46 (RUSTSEC-2026-0346 to 0349), and the updater no longer includes zip extraction, which MonHop's own updates never used (RUSTSEC-2026-0367 to 0369).

## [0.2.8] - 2026-10-13

### Changed

- MonHop for Mac is now signed by Gozzi LLC and notarized by Apple, so it opens with a double-click instead of the "unidentified developer" block. After updating to this version, macOS may ask once more for Accessibility, Input Monitoring and Keychain access, because earlier versions were not signed with a stable identity. Later updates keep those permissions.

## [0.2.7] - 2026-10-09

### Added

- Pair with a short code: one computer shows a 12-character code such as 7KQ4-M9XR-2HTW, you type it on the other, and both switch to Paired showing the same picture, one color and three symbols. It replaces copying a long code to each computer and comparing two 64-character fingerprints. A code works once, for two minutes, and is checked with SPAKE2 bound to the encrypted connection, so another device on the network gets a single guess per code and cannot test guesses afterwards.
- Each paired computer's card shows that pairing's picture, labeled "Pairing picture" and the same on both computers. Pointing at it explains what to do if the two computers show different pictures.

### Changed

- Minimizing MonHop hides it to the tray on Windows and to the menu bar on macOS. On a Mac the Dock icon shows only while the window is open.
- Pairing a new computer needs this version on both computers. Computers already paired keep working without pairing again, and sharing still works with 0.2.6.

### Fixed

- Opening MonHop on Windows while it already runs now brings up the running window instead of starting a second copy, which fought the first for the network port and could end a live session. After an update, the new version waits for the old one to finish quitting.
- A single oversized network packet sent to MonHop's port by any device on the network no longer ends a sharing session or stops a pairing.
- In a game that locks the mouse inside its window on Windows, turning toward the other computer no longer hands the mouse over mid-game. While a program locks the mouse, the edge works as a wall, and it opens again once the game lets go, as in its menus.

## [0.2.6] - 2026-10-06

### Added

- Use Ctrl as Command on a Mac: a new switch on the Windows computer's Home screen, off by default. With it on, a Windows keyboard controlling a Mac types Ctrl+C, Ctrl+V, Ctrl+Z and other shortcuts as the Mac's Command shortcuts, and the Windows key becomes Control. Ctrl+Tab still switches tabs, Alt+Tab switches apps, Ctrl+Left, Ctrl+Right, Ctrl+Backspace and Ctrl+Delete move and delete by word, and Ctrl+Alt+0 still dims the Mac.

### Changed

- Both computers need this version to share: it does not connect to 0.2.5 or earlier.

## [0.2.5] - 2026-09-30

A chevron at the pointer when a trackpad swipe turns the page, and a sharing button that says Connecting… until the computers are connected. This version still connects to 0.2.3 and 0.2.4, so computers can update one at a time.

### Added

- A swipe between pages now shows on the computer it lands on: a chevron blooms beside the pointer, pointing the way the page went.

### Fixed

- The sharing button no longer says Sharing before the computers are connected: it reads Connecting… with its dots circling quickly until the connection is up, then settles into Sharing.

## [0.2.4] - 2026-09-30

Middle-click autoscroll and trackpad page swipes across computers, a new sharing button, and a fix for keys held down when sharing starts. This version still connects to 0.2.3, so computers can update one at a time.

### Added

- A Windows mouse controlling a Mac autoscrolls with its middle button like it does on Windows: hold and drag, or click once and move, then click or press Escape to stop. A small ring marks where it started. Turn off Middle-click autoscroll on the Mac's Home screen to keep plain middle clicks and drags.
- A Mac trackpad controlling another computer swipes between pages: a quick two-finger swipe right goes back and left goes forward, while slower sideways scrolling still just scrolls. Turn off Swipe between pages on the Mac's Home screen to keep plain sideways scrolling.

### Changed

- The Start sharing button on Home is frosted glass with two dots for the two computers, ice and emerald. They circle each other quickly while connecting and slowly while sharing, glowing over a breathing green light, and stop side by side as the pause bars when you point at the button. Its words blur from one to the next instead of sliding up.

### Fixed

- A key or mouse button held down when sharing started no longer silently stops the pointer from crossing to another computer: Home names what to release.

## [0.2.3] - 2026-09-29

Several computers, and clipboard sharing. **Update every computer together:** this version cannot connect to 0.2.2 or earlier. Pairings and saved layouts carry over, and an older MonHop started later still finds its own settings untouched.

### Added

- Share with up to eight computers at once. Switch on each paired computer you want on Home; every switched-on computer stays connected, all their displays form one arrangement, and any computer's keyboard and mouse can move across all of them, including straight from one controlled computer to another. Each computer's card shows its own status, displays and control switches, and the top bar says how many computers you are sharing with. A computer shares with another only after you switch it on there too.
- Clipboard sharing, off until you turn it on in the Clipboard card on Home. Text up to 1 MB and images up to 32 MB that you copy go to connected computers that also have it on, over the same encrypted connection as your keyboard and mouse. A green Sharing pill shows when a computer on the other end shares back. Files are never sent, items that password managers mark as private are skipped, and what arrives stays on that computer. On a Mac, macOS asks once whether MonHop may read the clipboard.

### Changed

- Arranging displays works for any number of computers: drag each computer's block, and the pointer crosses wherever two blocks touch. Each computer is drawn in its own color.
- When two computers hold different saved layouts, the newer one wins on both, whichever computer made it.
- A paired computer that is switched off or out of range no longer interrupts sharing with the others, and MonHop reconnects to it by itself when it comes back.

### Fixed

- Dragging with the middle button, and apps that follow mouse movement rather than the pointer position, now work on a Mac controlled from another computer.
- Sharing stays connected, and the saved network is kept, when Windows renumbers the network adapter.

### Security

- Every incoming connection proves its address before any encryption work, each paired computer gets a limited number of connection attempts per second, and an attempt that does not finish within 3 seconds is dropped, so a flood of attempts cannot stall sharing.

## [0.2.2] - 2026-09-24

### Fixed

- MonHop no longer quits during a long network stall. A bug in the network library's queue for unsent packets crashed the app after a few seconds without a connection.

## [0.2.1] - 2026-09-24

### Fixed

- A short Wi-Fi stall no longer drops sharing for five seconds before it reconnects. When both computers paused at the same moment, one could wait for a signal it had already received.

## [0.2.0] - 2026-09-23

Both computers can control each other. **Breaking:** update both computers, pair them again, then arrange once. Saved layouts and the network choice from earlier versions are discarded.

### Added

- Either computer's keyboard and mouse can cross to the other and back. Touching the computer being controlled (a key, a click, a scroll or a deliberate mouse movement) hands it back to its own keyboard and mouse at once.
- Two switches on Home, "<A> can control <B>" and "<B> can control <A>", both on by default. Flipping one updates both computers; sharing reconnects for about two seconds.
- Mac trackpad gestures work on the other computer. On Windows a pinch zooms, a three-finger swipe up or down opens Task View, and left or right switches virtual desktops. While you control the other computer, the Mac no longer zooms or opens Mission Control behind it.

### Changed

- Home and Set up are redesigned: one compact card for the computer in use, a small Sharing pill with a green live outline, the connection status only in the top bar, and completed setup steps collapsed to one line.
- Switching between Home and Set up animates smoothly; the page transition no longer blurs the whole window.
- Sections that appear or disappear on Home, such as the control switches when sharing starts or pauses, glide in and out instead of popping. The header logo is white like the product name.
- Input stalls less on the computer being controlled. The periodic display check no longer runs on the thread that injects input, macOS no longer naps MonHop while sharing, Windows keeps its 1 ms timer while MonHop's window is hidden, and MonHop's packets ask Wi-Fi for voice priority.
- After a display change, the computer with the lower device id chooses the layout, and only after both computers' displays have held still for a second. The window comes forward only when you need to arrange.
- The pointer crosses to the other computer only when you push through the edge on purpose. Brushing the edge, reaching for a scrollbar or corner, or a quick flick stays on this computer.
- A lost input packet is recovered in about half the time.
- The display arrangement and display names update on both computers as soon as either changes.
- The menu-bar and tray icon is white while sharing, dimmed when idle, and red when sharing needs attention.

### Fixed

- Sharing no longer drops for five seconds when the Mac's Wi-Fi moves to another access point or band of the same network. Joining a network with a different name still ends it.
- Windows no longer ends sharing when its Wi-Fi starts roaming within the same network. It checks the network again when the roam finishes, and still ends sharing at once on a disconnect.
- When the Mac's input capture stops on its own, the other computer is told at once and reconnects, instead of waiting five seconds. The Mac also picks up capture renewals immediately and checks its input permission off the capture thread, so a brief hiccup no longer ends sharing.
- Double- and triple-clicks arrive on the other computer as one multi-click, even when the mouse moves slightly between the clicks.
- While the Mac controls the other computer, slow mouse movement and trackpad scroll no longer move the Mac's own cursor or scroll the app under it.
- Holding the pointer against the far edge of the other computer's screen no longer ends the session.
- Pausing sharing tells the other computer at once instead of leaving it waiting five seconds.
- The pointer no longer sticks at the edge when it comes back beside a shared monitor.
- The Sharing pill's outline animation stays on the edge while the pill resizes.
- A display change on the Mac ends sharing as a display change and resyncs, instead of as a failure with a ten-second wait.
- The computer whose displays did not change no longer reports that the other computer failed.
- A layout proposal interrupted by a brief disconnect or another display change is made again instead of leaving both computers waiting for you to arrange.
- Two computers can no longer bounce between the setup link and sharing when each remembered a different layout for its own displays.
- A display list that cannot be read for a moment while monitors reconnect is waited out instead of reported as an error.
- A computer that presents a different identity than the one paired now says to pair again, instead of retrying every two seconds forever.

### Removed

- The controlled test window, the "Input computer" choice and free arrangement mode.

## [0.1.4] - 2026-09-21

### Changed

- A display change goes straight to the layout update instead of retrying the old session first. The computer whose displays changed no longer waits ten seconds before reconnecting.
- The display-change banner appears only when the layout had to be adapted or when no saved layout fits. Switching to a remembered layout shows a brief inline "Updating the layout" line and nothing else.
- Use and Pause are one play/stop button that animates between states. Layout switches animate in the arrangement picture.
- Computer cards show the arrangement picture alone; the duplicate display lists are gone. Remembered layouts no longer carry a Remembered badge.

### Fixed

- Two computers on different MonHop versions both report the version mismatch instead of one of them dialing indefinitely.
- When another app holds the dimming shortcut at startup, MonHop keeps trying every few seconds and takes the shortcut over as soon as that app lets go, instead of giving up until the next launch. The Home card says so while it waits.

## [0.1.3] - 2026-09-21

Your computer stays connected while its displays change. The computer with the keyboard chooses the layout and sends it over; the other follows.

### Added

- Every paired computer lists the layouts made for it, remembered and saved, with the ones that fit right now marked. Forget any of them, even while that computer is away.
- Computer cards show each computer's displays: live while connected, last seen otherwise.

### Changed

- After a display change, the computer with the keyboard picks the remembered or adapted layout and applies it on both computers automatically. The other computer no longer guesses on its own, so the two never disagree.
- Pausing and choosing a computer act at once instead of waiting for the next check, and a layout that no longer fits no longer costs a ten-second retry delay.
- Clearer connection words: Connected, Sharing input, Connecting, Arranging displays. Expected transitions no longer read as failures.

### Fixed

- Reconnecting no longer stalls for up to two minutes when one computer is arranging while the other tries to share. Both computers now reach the same conclusion and join the same step.
- A layout whose crossings were all removed by a display change still shows the computer's displays instead of an empty card.

### Installation notes

- Install this version on both computers. The connection carries an arranging signal that older builds do not understand, and a computer on an older build says so instead of connecting.

## [0.1.2] - 2026-09-21

### Fixed

- Plugging a monitor back in brings back the layout you arranged for it. MonHop now recognizes a display by the monitor itself rather than the number the operating system assigns it, which changes on every reconnect on Apple silicon Macs.
- A monitor that appears while you share joins a free arrangement where the operating system places it, instead of being left out until you arrange again.
- A monitor that only moved in the operating system's arrangement keeps every crossing made for it.

## [0.1.1] - 2026-09-14

Use one keyboard and mouse across Mac and Windows. Pair once, then switch computers by crossing the screen edge.

### Added

- **Guided setup.** Pair with a short code and arrange your screens. Saved layouts return when those displays reconnect.
- **Multiple computers.** Remember sixteen paired computers and choose one to control.
- **Screen dimming.** Choose your preferred darkness and dim with a keyboard shortcut.
- **Everyday controls.** Menu bar and tray access, light and dark themes, and optional launch at login.
- **Update controls.** Check manually, opt into automatic checks, or restart to install.

### Changed

- **Smoother movement.** Mouse input arrives continuously instead of in batches.
- **Finer dimming.** One-percent adjustments, up to 99 percent darkness.

### Fixed

- macOS builds now include the permission needed to request Location access and recognize Wi-Fi networks during setup.
- Slow crossings no longer stick the pointer or send it into excluded screens.
- Sharing recovers after brief interruptions. Pausing or switching computers no longer reports a dropped connection.
- Quitting cancels unfinished downloads and waits for installation to finish. Failed Mac replacements leave the installed app intact.
- Failed Windows installer launches no longer leave MonHop stuck in shutdown. Stalled downloads stop instead of blocking sharing indefinitely.

### Security

- Sharing stays on your selected local connection with a paired computer.
- Updates require a valid signature. Opening MonHop does not capture input or change system permissions.
- Automatic checks are off until you opt in, including after older or unreadable settings. Update checks and downloads cannot run alongside sharing.

### Installation notes

- Apple silicon and Intel Macs require macOS 14+. Windows requires 64-bit Windows 10 or 11 with Microsoft Edge WebView2 Runtime installed.
- Apple notarization and Windows publisher signing are not configured. Your operating system may block or warn about installation.
- macOS permissions may need approval again after an update.

[Unreleased]: https://github.com/MannyGozzi/monhop/compare/v0.2.27...HEAD
[0.2.27]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.27
[0.2.26]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.26
[0.2.25]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.25
[0.2.24]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.24
[0.2.23]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.23
[0.2.22]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.22
[0.2.21]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.21
[0.2.20]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.20
[0.2.19]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.19
[0.2.18]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.18
[0.2.17]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.17
[0.2.16]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.16
[0.2.15]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.15
[0.2.14]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.14
[0.2.13]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.13
[0.2.12]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.12
[0.2.11]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.11
[0.2.10]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.10
[0.2.9]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.9
[0.2.8]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.8
[0.2.7]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.7
[0.2.6]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.6
[0.2.5]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.5
[0.2.4]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.4
[0.2.3]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.3
[0.2.2]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.2
[0.2.1]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.1
[0.2.0]: https://github.com/MannyGozzi/monhop/releases/tag/v0.2.0
[0.1.4]: https://github.com/MannyGozzi/monhop/releases/tag/v0.1.4
[0.1.3]: https://github.com/MannyGozzi/monhop/releases/tag/v0.1.3
[0.1.2]: https://github.com/MannyGozzi/monhop/releases/tag/v0.1.2
[0.1.1]: https://github.com/MannyGozzi/monhop/releases/tag/v0.1.1
