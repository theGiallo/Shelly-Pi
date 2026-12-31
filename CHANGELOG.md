# Changelog

## 0.1.15

- The energy check also compares the recorded energy with the power readings of the same minute or quarter hour, wherever there are readings all the way through. Energy that is more than three times what the power adds up to is listed, and the line says what the power readings add up to. This catches wrong energy that stays below the other limits.
- The energy check judges a plug by the most it has averaged over 15 minutes, not by its single highest instant, so one start-up spike can't loosen the limit. Each suspicious value now says what it means as an average power (for example "1.2 kW over the 8 h since the reading before, and this plug has never averaged more than 270 W").

## 0.1.14

- The energy check is stricter after long gaps: a value is also suspicious when it is more than the plug has ever been seen able to draw (its highest reading, plus half again) would allow in the time since the previous reading. This finds the smaller spikes (a 40 W dryer with 2.3 kWh after eight offline hours) that the first version let through. A counter that falls after a gap is judged the same way as it comes in.

## 0.1.13

- The energy check and the live protection now also catch a plug's lifetime total counted at once after a long gap without readings (for example while the multiplug was off). A rating of 4 kW allowed about 12 kWh in three hours, so those spikes passed; now the power readings on both sides of the gap are compared too, and a plug that drew 120 W before and after can't have used 9 kWh in between.

## 0.1.12

- Fixed spikes of several kWh in the energy and cost of a plug that restarted. A restarting plug can report an energy counter slightly below the last one; the Pi took that for a reset and counted the plug's whole lifetime total as used in one reading. Now a reading that uses more than a plug can draw since the previous one (4 kW, `max_plug_watts`) is not trusted, and the energy is worked out from the power reading instead. The Pi's log says when this happens.
- Settings has **Check the energy history**. It looks through the saved history for values that are more than a plug can use and lists them, each with a chart of the plug's power and recorded energy for three hours either side, all ticked: untick the ones to keep (or use Select all) and press Repair. The ticked values are replaced by what the power readings say was used, the totals above them are corrected to match, and the Pi saves a copy of its database first (the last three are kept in `repair-copies`).

## 0.1.11

- A dragged span has a **Use as custom range** button next to Clear selection. It turns the span into the Custom range for the whole dashboard (whole days, from the day it starts to the day it ends), ready to save as the bill period.
- The average energy and cost per day are shown under the total for the chosen range (from one day up), and as two extra columns, **Energy per day** and **Cost per day**, in the table for a dragged span.
- The edges of a dragged span can be moved: point at an edge until the pointer changes, then drag it. Dragging anywhere else still starts a new span.
- After an update the dashboard could keep running an old script from the browser's cache, so new buttons were missing until a forced reload. The browser now checks with the Pi before reusing any page file, which costs a few bytes when nothing changed.

## 0.1.10

- The tooltip on a chart no longer covers the lines or the dates on the axis. It sits beside the pointer in the free space above the drawn data, or above the chart when there is none.
- Drag across any chart to pick a stretch of time. Every chart shades it, and a table under the legend shows, for each plug and for all together, the cost and the energy at the start and at the end of it, and the difference (Delta). Both are running totals since the left edge of the chart, so Delta is what was spent or used inside the span. Click either date above the table to type an exact time. It works with a finger as well: drag sideways on the chart.

## 0.1.9

- The dashboard can show any span of days, not just the last N hours. **Custom** opens two date fields (first and last day, both included) and arrow buttons to step to the previous or next span. **Save as bill period** keeps the span on the Pi, so every phone and computer gets a **Bill** button for it. Stepping follows the bill's shape: whole months (1 Oct to 30 Nov) move by the same number of months, a bill from the 15th to the 14th moves from 15th to 14th, anything else by its own length in days. When the saved bill has ended, the panel offers **Start the next one**.
- Electricity prices can change over time. In Settings, **Add a price change** with the date the new prices start. Days before it keep the old prices, so past costs no longer move when the energy company raises or lowers its price. You can add as many changes as you need, and edit or remove each one.
- The About, license and changelog window has an X at the top right and closes when you click outside it.
- The Update page has a box to drag the downloaded file onto, next to the file picker.

## 0.1.8

- Switching a plug on or off from the dashboard now asks first ("Switch off My PC?"). Each plug has an **Ask before switching this plug** setting in its edit dialog, on by default, for things like a lamp where you'd rather not be asked.
- USB backups: a new choice, **Spread over time**, instead of keeping the newest N. Recent backups stay close together and older ones further apart (about every 1, 2, 4, 8 hours, then 1, 2, 4, 8, 16, 32 days and so on, up to 2 years), around 30 files in all however often you back up.
- Adding a plug: the page now says that the plug's reply (`restart_required: false`) is normal, and reminds you to put your phone back on the Pi's Wi-Fi (or your router's) before waiting for the plug to appear.

## 0.1.7

- The update file is now compressed (`shelly-pi-image_v<version>.tar.gz`, about a third of the size). The Update page unpacks it in your browser and sends the plain image to the Pi, and the Windows installer unpacks it on your PC, so the Pi never has to. A plain `.tar` still works.

## 0.1.6

- Setting the Pi's clock is now exact to a fraction of a second: the browser sends its time to the millisecond and the Pi adds the moment it took to get there, instead of ending up a second or two behind.
- The hardware clock is found by itself: the installer always switches on support for a DS3231 module, and Settings shows a **Hardware clock** row saying whether the Pi sees one. No on/off switch needed; plug the module in with the Pi powered off.
- Power: the confirmation now appears right under the buttons, and the page tells you when the Pi's helper isn't installed and nothing was done (instead of saying it is shutting down). An old request can no longer fire later by surprise.
- The update file you download is now named with the version, like `shelly-pi-image_v0.1.6.tar`. The Update page and the Windows installer find it by that name. The plain `shelly-pi-image.tar` stays on the release for now, because the Update page of version 0.1.5 and earlier looks for it.

## 0.1.5

- Backup files now have the app version at the end of the name, like `shelly-pi_2026-10-17_03-53-00_v0.1.5.zip`. Older names still work, and the USB drive cleanup counts both.
- Settings: **Power**, with buttons to shut down or restart the Pi, each asking for confirmation.
- Settings: the plugs can join a Wi-Fi network of your router instead of the Pi's own. The Add plug page finds them by mDNS, with a button that scans the network and the option to type an address.
- Pis without Wi-Fi: the setup script skips the access point and the DHCP server and starts in router mode.

## 0.1.4

- Settings has an "About, license and changelog" button.

## 0.1.3

- The phone QR code for the dashboard can carry the dashboard password, so the phone opens the page signed in. It is off by default.

## 0.1.2

- Only the version number changed. It was published to test updating from the dashboard.

## 0.1.1

- Settings: QR codes to join the Pi's Wi-Fi and to open the dashboard from a phone.
- Settings: **Update the app**. Download the new release on a device with internet, send it to the Pi, and it installs it and goes back to the old version by itself if the new one doesn't start.
- HTTPS: the certificate is now made for the Pi's real name (`shellypi.local`) and not for `localhost`.
- `shellypi.local` now resolves from the home network (mDNS is opened in the firewall).
- Installer: loads the image it brings even when an older one is already on the Pi.
- Installer: packing the project no longer fails when GNU tar is on the PC's path.

## 0.1.0

- First release: the dashboard for Shelly Plug M Gen3 plugs, the Wi-Fi the Pi hosts for them, history and costs, backups, HTTPS with the Pi's own certificate authority, and the one-click Windows installer.
