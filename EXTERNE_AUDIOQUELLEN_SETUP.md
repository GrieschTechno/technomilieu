# Externe Audioquellen · TEKKNO MILIEU RADIO

## Dateien
- \`worker/external-sources.js\`: Cloudflare Worker für Linkprüfung, Warteliste und freigegebene Playlist.
- \`admin-sources.html\`: Admin-Oberfläche für Linkprüfung und Freigabe.
- \`radio-config.js\`: öffentliche Worker-Basisadresse (keine Geheimnisse).
- \`index.html\`: öffentlicher Player lädt nach Konfiguration die freigegebene Worker-Playlist.

## Cloudflare-Einrichtung
1. Einen Worker mit dem Inhalt aus \`worker/external-sources.js\` anlegen.
2. Eine KV-Namespace erstellen und als Binding \`RADIO_ARCHIVE\` verbinden.
3. Worker-Secret \`ADMIN_TOKEN\` setzen (langes, zufälliges Geheimnis; nicht in GitHub oder HTML ablegen).
4. Variable \`ALLOWED_ORIGIN\` exakt auf die öffentliche Radio-Webseiten-Origin setzen, z. B. \`https://tekkno-milieu-radio-rdfb.netlify.app\`.
5. Worker bereitstellen und die \`workers.dev\`-Adresse in \`radio-config.js\` als \`window.RDFB_API_BASE\` eintragen.
6. Website neu bereitstellen. Admin-Seite ist dann unter \`/admin-sources.html\` erreichbar.

## Quellenregeln
- Archive.org: /details/, /download/ und /metadata/ werden auf Metadaten und unterstützte Audiodateien geprüft. Sammlungen werden in Seiten zu maximal 300 Dateien geprüft; im Admin-Bereich kann die nächste Seite nachgeladen werden. Nur freigegebene Dateien werden veröffentlicht.
- SoundCloud: offizieller oEmbed-/Widget-Player. Plattformbranding darf nicht entfernt oder verdeckt werden.
- YouTube: nur sichtbarer YouTube-Player. Kein Audio-Extrakt, kein versteckter Video-Player und keine Hintergrundwiedergabe.
- Der Link-Check bestätigt Metadaten/Einbettbarkeit, aber nicht die tatsächliche Wiedergabe auf jedem Gerät. Nach Freigabe ist ein Hörtest erforderlich.

## Sicherheit
- Admin-Endpunkte verlangen \`Authorization: Bearer ADMIN_TOKEN\`.
- Token wird in der Admin-Seite nicht dauerhaft gespeichert.
- Öffentliche Playlist ist nur lesbar.
- Admin-freigegebene Einträge werden dauerhaft im Cloudflare-KV unter `published` gespeichert; es wird keine Ablaufzeit (TTL) gesetzt.
- Es gibt keine automatische Begrenzung auf 500 veröffentlichte Einträge mehr. Die tatsächliche Gesamtkapazität bleibt durch die KV-Speicherlimits begrenzt.
- Ein Deployment des Workers löscht die KV-Daten nicht. Die KV-Namespace darf bei Updates nicht gelöscht oder neu angelegt werden.
- Keine beliebigen externen URLs als Proxy; nur festgelegte Plattformen werden akzeptiert.
- Ohne KV-Binding, Secret und erlaubte Origin funktioniert die API nicht.
- Keine Veröffentlichung auf der Live-Seite, bis der Worker konfiguriert und getestet wurde.

## Kosten / Grenzen
Die Implementierung nutzt Cloudflare Worker und KV. Verfügbarkeit und Limits richten sich nach dem jeweils aktiven Cloudflare-Tarif. Vor der Einrichtung prüfen, ob der kostenlose Tarif ohne Zahlungsmethode im bestehenden Konto verfügbar ist. Es wird kein kostenpflichtiger Tarif aktiviert. Die Codeänderungen allein aktivieren noch keinen Worker und veröffentlichen keine Audiodateien.
