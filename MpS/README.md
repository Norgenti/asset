# IPTV-server

Kleine server voor de IPTV-speler in de Media Bibliotheek. Hij haalt films, afleveringen en live tv bij je provider op en geeft ze door als HLS, zodat ze in Safari (iPhone, iPad, Mac) en via AirPlay op de Apple TV spelen. Video wordt niet opnieuw gecodeerd, alleen omgepakt; tijdelijke stukjes worden na het kijken gewist.

## Instellingen (omgevingsvariabelen)

| Naam | Wat |
|---|---|
| `IPTV_SERVER` | Adres van je provider, bijvoorbeeld `http://voorbeeld.com:8080` |
| `IPTV_GEBRUIKER` | Gebruikersnaam bij je provider (als *secret*) |
| `IPTV_WACHTWOORD` | Wachtwoord bij je provider (als *secret*) |
| `IPTV_SLEUTEL` | Dezelfde sleutel als `IPTV_SPELER_SLEUTEL` in Apps Script (als *secret*) |

Optioneel: `IPTV_MAX_VERBINDINGEN` (standaard 1), `SEGMENT_DUUR` (standaard 6 seconden).

## Adressen

- `/gezond` – controle of de server draait
- `/status/<sleutel>` – dataverbruik sinds de laatste start (voor Apps Script)
- `/s/<link>/…` – afspelen; links worden door Apps Script ondertekend en verlopen vanzelf
