# Rundenlauf Live-Tracker v3.1 (USB-QR-Scanner Fix + Smartphone QR-Login)

Mehrplatzfähige Web-App für einen Rundenlauf auf **Render.com** mit **universellem USB- & Kamera-QR-Scanner am Verpflegungspunkt (VP)**, **identischem QR-Code für den persönlichen Smartphone-Login**, **Echtzeit-Datenbank**, **öffentlicher Live-Rangliste** und **Excel-Export (`.xlsx`)**.

## Behoben in v3.1: Universeller USB-QR-Scanner-Empfang (Kein „Fenster ohne Fokus“-Fehler mehr)
- **Dedizierter unsichtbarer Scanner-Empfänger (`#qr-scanner-trap`):** Verankert den Tastaturfokus dauerhaft im Browserfenster, verhindert Fokusverlust durch Browser-Shortcuts (`/`-Schnellsuche in Firefox, `Alt+Numpad`-Menüleiste unter Windows, `Ctrl+J`-Downloads) und stellt den Fokus nach jedem Klick automatisch wieder her.
- **Kompatibel mit allen 2D-USB-Scanner-Modi:**
  - USB-HID Tastatur-Modus (DE-QWERTZ & US-QWERTY, mit oder ohne `Enter`/`Tab`-Suffix, schnell oder gedrosselt)
  - `Alt+Numpad` ASCII-Emulation & Unicode-Paket-Modus (Tera, Netum, Eyoyo, Inateck, Zebra, Honeywell, Datalogic)
  - **USB-COM / Serieller Modus (Web Serial):** Optionaler Direktverbindungs-Button (`🔌 USB-COM Modus`) in Chrome/Edge für Scanner, die als virtueller COM-Port konfiguriert sind.
- **Kein manuelles Tastendruck-Logging am VP:** Für Teilnehmer gibt es weiterhin kein sichtbares Textfeld und keine Namensbuttons – es werden ausschließlich kryptografische 24-stellige Läufer-QR-Codes akzeptiert.
- **Live-Funktionstest in der Verwaltung (`PIN: 1234`):** Neues Diagnosefeld *„USB-Scanner Funktionstest“*, mit dem der USB-Scanner vor dem Start direkt getestet werden kann, ohne eine Runde zu buchen.

## Import / Update in GitHub & Render.com
1. Entpacke `rundenlauf-live-tracker-github-v4.zip`.
2. Lade die entpackten Dateien (`package.json`, `server.js`, `index.html`, `runner.html`, `render.yaml`, `README.md`) in dein GitHub-Repository hoch (`Upload files` → `Commit changes`) – oder ersetze einfach `index.html` und `server.js` in deinem bestehenden Repository.
