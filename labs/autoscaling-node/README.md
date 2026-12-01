# Node-kuormitustesti Auto-scalingille

Testi-image: `fra.ocir.io/fr2nn44e4hr7/ci-compose-autoscaling-test:0.1.0`

Julkaistu amd64- ja arm64-versioina. Manifestin haku ilman kirjautumista on
varmistettu. Manifestin digest: `sha256:c75dde0c06873da1d6e9ee87b10ecbffccc1571e67a3e9a979769077189ccf54`.

Testipalvelu käyttää pelkkää Node.js:n standardikirjastoa. `/work` simuloi
käsittelyä odottamalla `IDLE_MS` millisekuntia. Samanaikaisesti käsitellään
`APP_WORKERS` pyyntöä; loput jonotetaan. Kuorman kasvaessa vasteaika kasvaa,
ja LB:n jakama liikenne uusille replikoille pienentää jonoa. Tämä testaa
vasteaikaan perustuvaa skaalausta, ei CPU:n kuormitukseen perustuvaa skaalausta.

`/ready` vastaa heti HTTP 200, vaikka työjono olisi täynnä. `/stats` näyttää
jonon, aktiiviset pyynnöt, valmistuneet pyynnöt ja vastaavan kontin tunnisteen.
Jonon täyttyessä `/work` palauttaa 503; katkenneet pyynnöt poistuvat jonosta.

## Deploymentin asetukset

Lisää normaali sovelluskontti ja valitse sille konfiguraation portti 8080.

| Asetus | Aloitusarvo |
| --- | --- |
| Image | `fra.ocir.io/fr2nn44e4hr7/ci-compose-autoscaling-test:0.1.0` |
| `PORT` | `8080` |
| `IDLE_MS` | `100` |
| `APP_WORKERS` | `1` |
| `MAX_QUEUE` | `1024` |
| Backend-portti | `8080` |
| Readiness | `/ready`, portti `8080`, HTTP `200` |
| Signaali | `httpProbe`, polku `/work` |
| Vasteajan raja | `350` ms |
| Peräkkäiset ylitykset | `2` yhden minuutin ikkunaa |
| Maksimimäärä master mukaan lukien | `3` |
| Cooldown | `60` sekuntia |

Controllerin image: `mikarinneoracle/ci-sidecar-autoscaler:2.0.2` (Docker Hub, amd64 ja arm64).
OCIR-kuvan on oltava kaikkien replikoiden vedettävissä. Nykyinen controller
ei pysty rekonstruoimaan maskattuja `imagePullSecrets`-salaisuuksia; yksinkertaisin
testiasetus on erikseen julkiseksi hyväksytty testirepositorio.

Verkon, listener-portin sekä backend- ja readiness-porttien avaukset ovat
käyttäjän vastuulla. CI Compose ei muuta security listejä tai NSG-sääntöjä.

## Kuorman ajaminen

Vaihda `<LB-IP>` luodun balancerin osoitteeksi. Käynnistä kuorma vasta, kun
masterin backend on terve. Mittaa ensin yhden käyttäjän vertailutaso:

```bash
node labs/autoscaling-node/load.js http://<LB-IP>/work 1 30
```

Sitten 8 rinnakkaista käyttäjää 10 minuutiksi:

```bash
node labs/autoscaling-node/load.js http://<LB-IP>/work 8 600
```

Tuloste näyttää 10 sekunnin välein keskiarvon, p95:n, virheet ja onnistuneet
vastaukset konttitunnisteittain. Aluksi yhden kontin vasteajan pitäisi kasvaa
jonotuksen vuoksi; lisäreplikoiden myötä vastaavia konttitunnisteita pitäisi
tulla lisää ja vasteajan laskea. Nämä ovat testin odotuksia, eivät todiste
OCI:ssa onnistuneesta skaalauksesta.

Pysäytä kuormageneraattori Ctrl-C:llä. Automaattista scale-downia ei ole:
poista ylimääräiset replikat masterin **Scale down** -painikkeella tai käytä
ryhmän purkamisen vahvistettua toimintoa.

## Imagen rakentaminen ja julkaiseminen

```bash
docker buildx build --platform linux/amd64,linux/arm64 \
  -t fra.ocir.io/fr2nn44e4hr7/ci-compose-autoscaling-test:0.1.0 \
  --push labs/autoscaling-node
```

Build-konteksti sisältää vain Dockerfilen ja `server.js`:n. OCI-tunnuksia,
projektikonfiguraatioita tai riippuvuuksia ei kopioida imageen.
