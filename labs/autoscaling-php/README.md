# PHP Auto-scaling -labi

Tämä hakemisto sisältää CI Composen kuormitus- ja skaalaustesteihin tarkoitetun
esimerkkisovelluksen lähdekoodin ja imagen builditiedostot. Sovellus on tarkoitettu
labikäyttöön. Labin käyttö ei vaadi imagen rakentamista: tuo
[compose.yaml](compose.yaml), joka käyttää alla mainittua valmista julkista imagea.
Builditiedostot ja paikalliset testit ovat mukana sovelluksen ylläpitoa varten.
Pidä omat tunnukset, ympäristökohtaiset asetukset ja ajolokit tämän hakemiston ulkopuolella.

Selainohje: `/autoscaling-php.html`. Yksi sovelluskontti sisältää Apache 2.4.69:n
ja PHP 8.5.12:n. LB/NLB ohjaa suoraan porttiin 8080. Controller lisätään vain
masteriin; replikat sisältävät saman Apache/PHP-sovelluksen ilman controlleria.

Image: `mikarinneoracle/ci-compose-autoscaling-php:0.1.0`.
Molemmat arkkitehtuurit (`amd64`, `arm64`) on julkaistu julkiseen Docker Hub -repositorioon.
Manifestin haku ilman kirjautumista on varmistettu; erillistä OCIR-kirjautumista ei tarvita.

Sekä PHP-testikontti että controller tukevat `linux/amd64`- (x86) ja
`linux/arm64`-arkkitehtuuria saman version tagin alla. Sama YAML toimii molemmilla;
valitse x86 tai ARM CI Composessa.

Importoitava [compose.yaml](compose.yaml) on myös selainohjeen lopussa.

| Asetus | Testin aloitusarvo |
| --- | --- |
| Backend- ja readiness-portti | `8080` |
| Readiness | `/ready`, HTTP `200` |
| Liveness | `/health` (myös `/health/`), HTTP `200`, JSON `{"healthy":true}` |
| Signaali | `httpProbe`, `/work` |
| Vasteajan raja | `350` ms |
| Peräkkäiset ylitykset | `2` yhden minuutin ikkunaa |
| Maksimi master mukaan lukien | `3` |
| Cooldown | `60` s |
| `IDLE_MS` | `100` ms, sallittu `0..2000` |
| `APP_WORKERS` | `1` sovelluksen työpaikka, sallittu `1..8` |
| `MAX_WAIT_MS` | `4000` ms jonotusta, sallittu `1..10000` |

**Huom:** `APP_WORKERS` on PHP-sovelluksen asetus, ei controllerin asetus tai replikoiden määrä. Replikoiden maksimi asetetaan Auto-scaling-lomakkeessa.

`/work` varaa yhden kontin sisäisen työpaikan ja odottaa `IDLE_MS`.
Saman kontin pyynnöt jonoutuvat vapaata työpaikkaa odottaen. Uusi replika
tuo omat työpaikkansa, joten LB:n jakama kuorma pienentää jonoa.
Jonotuksen aikarajan ylittyessä vastaus on 503.

`/ready` on Apachen suoraan tarjoama staattinen vastaus, joka ohittaa PHP:n
ja sovelluksen työjonon. `/` ja `/stats` palauttavat kontin tunnisteen ja
asetukset; `/stats` näyttää myös PHP-version ja upload-asetukset. PHP-vastauksen
`X-Replica`-header ja JSON-kenttä `instance` tunnistavat vastaavan replikan
pyynnön paikallisella palvelin-IP:llä (`SERVER_ADDR`). OCI LB:n kautta tämä
on backendin private IP, joten kuormatestin replikoiden jakauma erottuu myös
silloin, kun kaikkien Container Instancejen hostname on `localhost`.

Pidä labin kuormageneraattorin rinnakkaisuus arvossa 8. Apachelle on varattu
16 aloituskäsittelijää ja enintään 64 käsittelijää. Kaikkien Apache-käsittelijöiden
kyllästyminen voi viivästyttää myös readinessia, vaikka se ohittaa PHP-työjonon.
Tämä on rajattu vasteaikatesti; se ei kuormita CPU:ta tarkoituksella.

Kuormageneraattori toimii paikallisella Node.js 22+:lla. Sovelluskontti ei
sisällä Nodea. Vaihda osoitteeksi luodun balancerin osoite:

```bash
node labs/autoscaling-php/load.js http://<LB-IP>/work 1 30
node labs/autoscaling-php/load.js http://<LB-IP>/work 8 600
```

Tuloste kertoo keskiarvon, p95:n, virheet ja vastausmäärät konttitunnisteittain.
Skaalauksen pitäisi lisätä tunnisteita ja laskea vasteaikoja. OCI:ssa tapahtuva
skaalaus on vielä erikseen todennettava testillä.

Kuorman lopettaminen ei poista replikoita automaattisesti. Avaa LB-riviltä
**Load Balancer Details** ja valitse **Scale down to minimum**. Masterin
**Delete** poistaa vahvistuksen jälkeen koko ryhmän ja LB/NLB:n. Verkon ja porttien
avaukset ovat käyttäjän vastuulla; CI Compose ei muuta niitä.

Tietoturvaversiot ja aiemman tarkistuksen yhteenveto ja rajaukset:
[SECURITY-CHECK.md](SECURITY-CHECK.md).

Valinnainen build ja paikallinen HTTP-testi (oman koneen arkkitehtuurille):

```bash
docker build -t ci-compose-autoscaling-php:local labs/autoscaling-php
node labs/autoscaling-php/test-image.js ci-compose-autoscaling-php:local
```

## Controllerin lokit OCI Loggingiin

Lisää importin jälkeen **Add Sidecar → LogWriter**. Galleria valitsee x86- tai
ARM-version; sama PHP-YAML toimii edelleen kummallakin arkkitehtuurilla.
YAML määrittelee `logs`-volyymin polkuun `/var/log`; käytä samaa LogWriterissa.

- `log_file=/var/log/ci-compose/autoscaler.log`
- `log_ocid`: olemassa olevan OCI custom login OCID samassa alueessa ja compartmentissa
- `log_header=php-autoscaling-controller`

Aseta valitun konfiguraation log group vastaamaan kohdelokia. Varaa LogWriterille
0.5 GB ja 0.25 vCPU; PHP:lle 1 GB ja 0.5 vCPU ja controllerille 0.5 GB ja 0.25 vCPU.
Controller `0.1.1` saa jaetun volyymin automaattisesti, kun tämä LogWriter löytyy.
Vain controller jää masteriin. Kaikki käyttäjän sidecarit, myös tämä
LogWriter, kopioituvat replikoihin ja säilyvät standalone-korvauksessa, kun
auto-scaling poistetaan.

Käytä **Policies Setup** -näkymän yhteistä policy-listaa olemassa olevalle
dynamic groupille. Lista sisältää LB/NLB-oikeudet ja `use log-content` -oikeuden.
Oikeudet koskevat kaikkia ryhmään kuuluvia CI-instansseja. Deployment ei luo
master-kohtaisia IAM-resursseja. `use log-content` ei anna lokien tai log groupien
luonti-/poisto-oikeutta.

Controller kirjoittaa JSON-rivejä sekä stdoutiin että tiedostoon. Tapahtumia ovat
`SCALE_REQUESTED`, `CHILD_CREATED`, `SCALE_COMPLETE`, `RECONCILE_ERROR` ja
`CONTROLLER_STARTED`. Tiedosto kiertää 5 MB kohdalla ja säilyttää yhden varmuuskopion.
LogWriter seuraa uusia rivejä, joten sen käynnistystä edeltävät rivit eivät
välttämättä siirry. OCI Loggingiin päätyminen vahvistetaan erikseen pilvitestissä.

PHP-sovelluksen pyyntö- ja Apache/PHP-virhelokit kirjoitetaan samaan tiedostoon
sekä stdout/stderr-virtaan. Sovellusriveissä on `source: php-app`, instanssin nimi
ja tyyppi `APP_HTTP_REQUEST` tai `APP_ERROR`. Pyyntöloki sisältää metodin, polun,
HTTP-statuksen ja keston; query-arvoja, headereita tai bodya ei kirjata.
Tavalliset `/ready`-pyynnöt jäävät vain stdoutiin. Tiedosto avataan uudelleen
jokaisella rivillä, joten controllerin lokirotaatio ei katkaise sovelluslokia.
LogWriter kopioidaan myös replikoihin samalla imagella, lokikohteella ja
mount-asetuksilla. Masterissa se lähettää sovelluksen ja controllerin lokit;
replikoissa se lähettää sovelluslokit samasta tiedostopolusta samaan OCI-lokiin.
Vain controller jätetään pois replikoista.

## Rolling update -testi

Aseta Auto-scaling-konfiguraatioon minimi `2`, maksimi `2` ja automaattinen
scale-out pois. Pelkkä konfiguraation tallennus ei muuta olemassa olevaa ryhmää.
Avaa masterin **Edit**, muuta esimerkiksi PHP-sovelluksen `IDLE_MS`-arvoa ja
valitse **Save**. Tarkista vahvistuksesta instanssimäärä ja drain-aika.

Etenemismodaali näyttää masterin ja replikoiden vaihdon. Pidä samalla kevyt
HTTP-kuorma LB:n osoitteeseen ja tarkista onnistuneet vastaukset sekä uudet
sovellusasetukset. Palvelin jatkaa työtä, vaikka modaali suljetaan; avaa se
uudelleen painamalla **Load balancer** -riviä. Tämä on erillinen hyväksymistesti,
ei vielä todennettu katkeamaton OCI-päivitys. Katso [rolling update -ohje](../../docs/ROLLING_UPDATES.md).

## Rolling restart -testi: saman imagen tagin päivitys

1. Aseta minimiksi vähintään `2` ja odota kaikkien backendien terveyttä. Ota päivitetty controller `mikarinneoracle/ci-sidecar-autoscaler:2.0.2` kerran käyttöön masterin **Edit → Save** -polulla. Se sisältää skaalauksen huoltokuittauksen.
2. Jos testaat versionvaihtoa, käytä omaa sovellusimagea ja rekisterirepositoriota. Lisää vastaukseen näkyvä versionumero. Deployaa ensin versio A ja julkaise sitten versio B samalla käytössä olevalla tagilla. Kytke automaattinen scale-out OFF ja ota se käyttöön Edit → Save -polulla ennen B:n julkaisemista, jotta uusi replika ei hae versiota etukäteen. Älä muuta image-URL:ää, tagia/digestiä tai ENV-asetuksia tässä testissä: niiden muuttamiseen käytetään Edit → Save -polkua.
3. Käynnistä kevyt kuorma: `node labs/autoscaling-php/load.js http://LB_ADDRESS/work 1 600`. Yhden jäljelle jäävän instanssin pitää pystyä palvelemaan kuorma.
4. Valitse masterilta **Restart group**. LB:n huoltomerkintä pyytää controlleria pysäyttämään skaalauksen, ja työ odottaa kuittauksen ennen ensimmäistä drainia. Master ja replikat käsitellään yksi kerrallaan: drain, drain-aika, stop/start, drainin poisto ja backendin terveystarkistus. Controller pysyy tauolla myös oman restarttinsa jälkeen.
5. Seuraa LB-modaalista etenemistä ja controller-lokista `MAINTENANCE_PAUSED` / `MAINTENANCE_RESUMED`. Varmista kaikkien backendien version B vastaukset, terveet backendit ja samat CI-tunnisteet sekä LB:n osoite/listener. `load.js` näyttää virheet ja IP-jakauman; sovelluksen versionumero tarkistetaan erikseen.

Muuttamattomalla PHP-labi-imagella voit testata restartin järjestyksen ja backendien terveyden, mutta vastauksessa ei ole erillistä sovellusrelease-kenttää. Vain imagen sisältö saman tagin takana voi päivittyä tässä polussa; eri imageviittaus tai ENV vaatii Edit → Save -rollauksen. OCI stop/start hävittää ephemeral-levyn datan. Yhden instanssin ryhmässä on katko, eikä pitkien yhteyksien säilymistä luvata drain-ajan yli.

Epäonnistuminen jättää skaalauksen tauolle: korjaa syy ja valitse **Resume update**. Jos vanha controller ei kuittaa taukoa, yhtäkään jäsentä ei muuteta; peru operaatio, päivitä controller Edit → Save -polulla ja yritä uudelleen. **Stop group** säilyttää controller-ensin-pysäytyksen. Jo pysäytetyn tai osittain pysäytetyn ryhmän Restart käynnistää replikat ennen masteria; siinä ei luvata katkottomuutta.

### Backend-IP-tunniste, 2026-11-03

`0.1.0` päivitetty Docker Hubiin: `sha256:401fd385f8993861f3a701aeaba5d754e6909d5776b622b976db81f663538a43`.
Apache-vastauksen `instance` ja `X-Replica` käyttävät pyynnön paikallista IP:tä.
Hyväksymistestit läpäisty amd64- ja arm64-imageilla: tunniste vastaa kontin omaa
verkko-osoitetta, asiakkaan forwarding-headerit eivät muuta tunnistetta, ja
work-jonotus, readiness sekä lokitus toimivat edelleen. Jo käynnissä olevat
OCI-kontit saavat uuden sovelluskoodin seuraavassa deployment-päivityksessä.

### Liveness-endpoint, 2026-11-06

`0.1.0` päivitetty Docker Hubiin (amd64 ja arm64):
`sha256:2518d09daef9ed1724002c3bc5ca29a40388ec0816e5683b2f4693abc4868b12`.
`/health` ja `/health/` palauttavat staattisesti HTTP 200 ja `{"healthy":true}`.
Molempien arkkitehtuurien image-testit läpäisty.

Ensimmäisen liveness-julkaisun paikallinen testi
read-only-rootilla ja kirjoitettavalla `/tmp`:llä pysähtyi Apachen PID-tiedostoon
`/run/apache2/httpd.pid` (AH00099/AH00100, exit 1). Pelkkä liveness-endpoint
ei korjaa tätä käynnistysvirhettä. Ajonaikainen PID-polku on siirrettävä
kirjoitettavaan `/tmp`:iin ja muut kirjoitukset tarkistettava ennen
read-only-ympäristön hyväksymistestiä.

### Apachen väliaikainen PID-tiedosto, 2026-11-06

PID-tiedosto on nyt `/tmp/ci-compose-httpd.pid`. Se on vain Apachen sisäistä
prosessitilaa; labin portit, sovellusasetukset ja jaettu lokipolku eivät muutu.
Pysyvä levy ei ole PID-tiedostolle tarpeen.

Julkaistu samalla `0.1.0`-tagilla (amd64 ja arm64), rekisteristä varmistettu digest:
`sha256:8b357deb82963e562bf8c3cf6d2f8f57dbe0f6358648e2076d2d5202cff6b1f8`.

Molempien arkkitehtuurien image-testit läpäistiin tavallisessa labiajossa ja
read-only-rootilla, jossa vain `/tmp` on kirjoitettava. Testit kattavat
käynnistyksen, `/ready`- ja `/health`-vastaukset, IP-tunnisteen ja työjonotuksen.
Normaalissa labiajossa myös jaettu loki ja sen rotaatio tarkistetaan.
Read-only-ajossa jaettuun lokitiedostoon kirjoittaminen epäonnistuu hallitusti;
stdout/stderr-lokitus jatkuu. Kohdeympäristön deployment-testi tehdään erikseen.

```sh
node labs/autoscaling-php/test-image.js mikarinneoracle/ci-compose-autoscaling-php:0.1.0 linux/amd64 --read-only
node labs/autoscaling-php/test-image.js mikarinneoracle/ci-compose-autoscaling-php:0.1.0 linux/arm64 --read-only
```
