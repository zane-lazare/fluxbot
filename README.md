<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/logo-dark.png">
    <img src="img/logo-light.png" alt="Open Fluxbot logo" width="140">
  </picture>
</p>

<h1 align="center">Open Fluxbot</h1>

<p align="center"><b>An open soil CO₂ flux chamber for ecological restoration monitoring</b></p>

<p align="center">
  <a href="https://github.com/zane-lazare/fluxbot/releases/latest"><img src="https://img.shields.io/github/v/release/zane-lazare/fluxbot?label=release&color=3d7ea6" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Android-7.0%2B-3DDC84?logo=android&logoColor=white" alt="Android 7.0 or later">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-lightgrey" alt="MIT licence"></a>
</p>

Open Fluxbot is an open soil CO2 flux sensor for ecological restoration monitoring. It is a standalone,
battery-powered chamber which stays in the ground: at a set interval it closes its lid, records the rise in CO2
inside the sealed chamber, opens again and stores the result on an SD card. A field worker then swipes a magnet
over the lid of the ground box and downloads the stored measurement cycles over Bluetooth Low Energy with the companion Android app.

<p align="center">
  <img src="img/20261213_175345.jpg" alt="An Open Fluxbot chamber on its display stand" width="29%">
  <img src="img/x_all_dark.png" alt="Exploded render of the Open Fluxbot chamber, servo pod and ground box" width="69%">
</p>

## Download the Android app

<p align="center">
  <a href="https://github.com/zane-lazare/fluxbot/releases/latest/download/Fluxbot.apk"><img src="https://img.shields.io/badge/Download-Fluxbot.apk-3DDC84?style=for-the-badge&logo=android&logoColor=white" alt="Download Fluxbot.apk" height="44"></a>
</p>

1. Open the download link on the phone (Android 7.0 or later) and tap the downloaded file to install it.
2. The first time, Android asks you to allow your browser or file manager to install unknown apps; allow it once.
   Later versions from the same link install over the top and keep your data.
3. To connect to a unit, open the app, swipe a magnet over the lid of the ground box so that it starts advertising, and tap
   the unit in the scan list. The app asks for the unit's pairing passkey on the first connection; the passkey is
   given with the unit and is not published here.

The release notes for each version are on the [Releases](https://github.com/zane-lazare/fluxbot/releases) page.

<p align="center">
  <img src="img/app-device.webp" alt="The app's device page, showing the unit's lid state, battery and device information" width="44%">
  <img src="img/app-chart.webp" alt="A downloaded measurement cycle, showing the CO2 rise during the closed-lid burst and its fitted slope" width="54%">
</p>

## Funding

<img src="img/eu-emblem.svg" alt="Emblem of the European Union: a circle of twelve gold stars on a blue background" width="120" align="left">

**Funded by the European Union** under Grant Agreement No. 101214441. Views and opinions expressed are however those
of the author(s) only and do not necessarily reflect those of the European Union or the granting authority. Neither
the European Union nor the granting authority can be held responsible for them.

<br clear="left">

## Licence

The app is released under the MIT licence (see `LICENSE`). Copyright (c) 2026 Zane Lazare.
