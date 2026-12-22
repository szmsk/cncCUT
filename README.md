# cncCUT Pro — Eckert DIN

Desktopowa aplikacja CAD/CAM (Electron) do przygotowania, edycji i symulacji programów cięcia plazmowego dla sterowników **Eckert DIN**.

**Autor:** Szymon Kloskowski

## Główne funkcje

- **Obsługa formatów `.NCP` i `.DXF`:**
  - Import i eksport programów Eckert DIN (`.ncp`, `.nc`, `.cnc`) z zachowaniem struktury CRLF.
  - Import plików ASCII `.dxf` (`LINE`, `CIRCLE`, `ARC`, `LWPOLYLINE`, `POLYLINE`, `SPLINE`, `ELLIPSE`, `BLOCKS`/`INSERT`), automatyczne domykanie konturów po końcach i grupowanie otwartych konturów pod jednym detalem.
  - Zapamiętywanie ostatnio otwartej/zapisanej ścieżki oraz domyślnych parametrów blachy w `settings.json`.
- **Edycja geometrii i wpaleń:**
  - Zmiana średnicy otworów (pojedynczo i grupowo).
  - Edycja wejścia (**Lead-In**) i wyjścia (**Lead-Out**): liniowe oraz łukowe (`Promień R [mm]` i `Długość [mm]`), osobno dla **Konturów** i **Otworów**, z automatyczną synchronizacją dla takich samych otworów w elemencie.
  - Przesuwanie punktu wpalenia z przyciąganiem do narożników oraz obsługą otwartych linii (cięcie od jednego końca do drugiego).
  - Wybór strony konturu (**Zewnętrzny** / **Wewnętrzny**), kierunku cięcia (`CW`/`CCW`), kompensacji (`G41`/`G42`/`G40`) oraz `FEEDOVR`.
  - Mostki (mikro-złącza), wspólna linia (*Common Line Cut*) oraz optymalizacja kolejności cięcia.
- **Cięcie łańcuchowe (łączenie wpaleń):**
  - Ciągłe przejście robocze `G1` z włączonym palnikiem (`TECHNOLOGY_ON`) od końca jednego elementu do początku następnego.
  - Możliwość klikania punktów pośrednich trasy pomiędzy elementami.
  - Otwory wewnętrzne są zawsze wypalane przed łańcuchem konturów zewnętrznych.
- **Nesting i bezpieczny odstęp:**
  - Biblioteka wielu detali na jednym arkuszu z ustawianiem ilości sztuk i obrotem o 90°.
  - Automatyczny nesting 2D (MaxRects + dokładna detekcja kolizji wielokątów wraz z wpaleniami).
  - W pełni edytowalny bezpieczny odstęp od krawędzi blachy (jednakowy lub osobny `L / P / D / G`) oraz między detalami, z płynnym ślizganiem wzdłuż krawędzi i automatyczną aktualizacją rozłożenia.
- **Narzędzia robocze i podgląd:**
  - Zaznaczanie pojedyncze, wielokrotne (`Shift+klik`) oraz prostokątem (`Shift+przeciągnięcie`), grupowe przesuwanie, zmiana kierunku/kompensacji i usuwanie (`Delete`).
  - **Linijka** z przyciąganiem do środków otworów, narożników, krawędzi oraz blokadą poziomu/pionu (`Shift`).
  - Przełączniki warstw w głównym menu **Widok** (*Siatka, Wpalenia, Kolejność, Wymiary, Przejazdy G0*).
  - Wbudowana symulacja palnika i podgląd kodu `.NCP` (domyślnie zwinięty).
  - Start z pustym arkuszem w zmaksymalizowanym oknie oraz subtelny znak wodny *Metals Works* zakotwiczony na środku arkusza.

## Skróty klawiszowe

| Skrót | Akcja |
| --- | --- |
| `V` | Wybierz (`Shift+klik` lub `Shift+przeciągnij` — zaznacz wiele) |
| `M` | Przesuń cały detal |
| `P` | Punkt wpalenia (przyciąga do narożników) |
| `B` | Mostek (mikro-złącze) |
| `C` | Połącz wpalenia (łańcuch + punkty pośrednie trasy) |
| `R` | Linijka (snap do środków otworów i krawędzi, `Shift` — poziom/pion) |
| `F` / `Ctrl+0` | Dopasuj widok |
| `Ctrl+Z` / `Ctrl+Y` | Cofnij / Ponów |
| `Delete` | Usuń zaznaczone kontury |
| `F12` | Narzędzia deweloperskie |

## Uruchomienie, testy i budowanie

Wymagania: **Node.js** (z `npm`).

```bash
# Instalacja zależności
npm install

# Uruchomienie aplikacji
npm start

# Testy jednostkowe (Vitest)
npm test

# Zbudowanie paczki Windows (dist/win-unpacked)
npm run pack
```

## Struktura projektu

```text
├── assets/            # Ikona aplikacji i znak wodny Metals Works
├── electron/          # Proces główny (main.cjs) i preload (preload.cjs)
├── scripts/           # Skrypty pomocnicze (ikona, skrót na pulpicie)
├── src/
│   ├── core/          # Model, parser/eksporter NCP, importer DXF, operacje CAM, nesting
│   └── renderer/      # Interfejs (index.html, styles.css, app.js) i silnik Canvas (canvas-engine.js)
└── tests/             # Testy Vitest (CAM, round-trip NCP/DXF, nesting)
```
