#!/usr/bin/env python3
"""
fetch_data.py -- Descarga, cachea y normaliza resultados y cuotas PRE-PARTIDO
de football-data.co.uk para el backtest aislado de research/backtest_prematch.

No toca la base de datos, los crons, los modelos en produccion ni ningun archivo
fuera de research/backtest_prematch/data/.

Fuente: https://football-data.co.uk/mmz4281/<temporada>/<division>.csv
Temporadas: 2017/18 .. 2026/27 (10 temporadas; la ultima esta en curso).
Ligas: 5 top (E0, SP1, D1, I1, F1) + 8 secundarias (E1, E2, D2, N1, T1, P1,
B1, SC0).

Salidas:
  data/raw/<season>/<div>.csv          cache crudo tal cual lo publica la fuente
  data/manifest.json                   URL, sha256, bytes, filas y fecha de descarga
  data/processed/matches.parquet       tabla normalizada (una fila = un partido)
  data/processed/coverage.json         cobertura de cuotas por liga/mercado

Uso:
  python fetch_data.py                 # usa cache, descarga lo que falte
  python fetch_data.py --force         # vuelve a descargar todo
  python fetch_data.py --leagues E0,SP1 --seasons 2024/25,2025/26
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable

import numpy as np
import pandas as pd
import requests

from markets import dnb_odds_from_1x2

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
RAW_DIR = DATA_DIR / "raw"
PROCESSED_DIR = DATA_DIR / "processed"
MANIFEST_PATH = DATA_DIR / "manifest.json"

BASE_URL = "https://football-data.co.uk/mmz4281/{season}/{div}.csv"
USER_AGENT = (
    "Mozilla/5.0 (research backtest prematch; "
    "contact: local-research@example.invalid)"
)

# Etiqueta legible -> codigo de temporada usado por football-data.co.uk.
SEASONS: dict[str, str] = {
    "2017/18": "1718",
    "2018/19": "1819",
    "2019/20": "1920",
    "2020/21": "2021",
    "2021/22": "2122",
    "2022/23": "2223",
    "2023/24": "2324",
    "2024/25": "2425",
    "2025/26": "2526",
    "2026/27": "2627",
}

# division -> (nombre, pais, tier, grupo)
LEAGUES: dict[str, dict] = {
    "E0": {"name": "Premier League", "country": "England", "tier": 1, "group": "top"},
    "SP1": {"name": "La Liga", "country": "Spain", "tier": 1, "group": "top"},
    "D1": {"name": "Bundesliga", "country": "Germany", "tier": 1, "group": "top"},
    "I1": {"name": "Serie A", "country": "Italy", "tier": 1, "group": "top"},
    "F1": {"name": "Ligue 1", "country": "France", "tier": 1, "group": "top"},
    "E1": {"name": "Championship", "country": "England", "tier": 2, "group": "secondary"},
    "E2": {"name": "League One", "country": "England", "tier": 3, "group": "secondary"},
    "D2": {"name": "2. Bundesliga", "country": "Germany", "tier": 2, "group": "secondary"},
    "N1": {"name": "Eredivisie", "country": "Netherlands", "tier": 1, "group": "secondary"},
    "T1": {"name": "Super Lig", "country": "Turkey", "tier": 1, "group": "secondary"},
    "P1": {"name": "Primeira Liga", "country": "Portugal", "tier": 1, "group": "secondary"},
    "B1": {"name": "Jupiler Pro League", "country": "Belgium", "tier": 1, "group": "secondary"},
    "SC0": {"name": "Scottish Premiership", "country": "Scotland", "tier": 1, "group": "secondary"},
}

# ---------------------------------------------------------------------------
# Nombres de equipo
# ---------------------------------------------------------------------------
# Clave normalizada (minusculas, sin acentos ni puntuacion) -> nombre canonico.
# Solo se listan variantes reales detectadas al comparar los nombres que publica
# football-data.co.uk entre temporadas; el resto se conserva tal cual.
TEAM_ALIASES: dict[str, str] = {
    # Inglaterra
    "nottm forest": "Nott'm Forest",
    "nott'm forest": "Nott'm Forest",
    "sheffield weds": "Sheffield Weds",
    "sheffield wednesday": "Sheffield Weds",
    "west brom": "West Brom",
    "west bromwich albion": "West Brom",
    "qpr": "QPR",
    "queens park rangers": "QPR",
    "man united": "Man United",
    "manchester united": "Man United",
    "man city": "Man City",
    "manchester city": "Man City",
    "newcastle": "Newcastle",
    "newcastle utd": "Newcastle",
    "tottenham": "Tottenham",
    "spurs": "Tottenham",
    "west ham": "West Ham",
    "brighton": "Brighton",
    "bristol city": "Bristol City",
    "bristol rovers": "Bristol Rovers",
    "mk dons": "MK Dons",
    "milton keynes dons": "MK Dons",
    "afc wimbledon": "AFC Wimbledon",
    "sutton united": "Sutton",
    # Espana
    "ath bilbao": "Ath Bilbao",
    "athletic bilbao": "Ath Bilbao",
    "ath madrid": "Ath Madrid",
    "atletico madrid": "Ath Madrid",
    "atletico de madrid": "Ath Madrid",
    "sociedad": "Sociedad",
    "real sociedad": "Sociedad",
    "espanol": "Espanol",
    "espanyol": "Espanol",
    "la coruna": "La Coruna",
    "deportivo la coruna": "La Coruna",
    "rayo vallecano": "Rayo Vallecano",
    "real betis": "Betis",
    "real valladolid": "Valladolid",
    # Italia
    "inter": "Inter",
    "internazionale": "Inter",
    "milan": "Milan",
    "ac milan": "Milan",
    "roma": "Roma",
    "as roma": "Roma",
    "juventus": "Juventus",
    "spal": "Spal",
    "verona": "Verona",
    "hellas verona": "Verona",
    # Alemania
    "bayern munich": "Bayern Munich",
    "bayern munchen": "Bayern Munich",
    "dortmund": "Dortmund",
    "borussia dortmund": "Dortmund",
    "bayer leverkusen": "Leverkusen",
    "leverkusen": "Leverkusen",
    "ein frankfurt": "Ein Frankfurt",
    "eintracht frankfurt": "Ein Frankfurt",
    "fc koln": "FC Koln",
    "koln": "FC Koln",
    "mgladbach": "M'gladbach",
    "m'gladbach": "M'gladbach",
    "monchengladbach": "M'gladbach",
    "schalke 04": "Schalke 04",
    "schalke": "Schalke 04",
    "rb leipzig": "RB Leipzig",
    "leipzig": "RB Leipzig",
    "union berlin": "Union Berlin",
    "hertha": "Hertha",
    "hertha berlin": "Hertha",
    "hamburg": "Hamburg",
    "hamburger sv": "Hamburg",
    "stuttgart": "Stuttgart",
    "vfb stuttgart": "Stuttgart",
    "wolfsburg": "Wolfsburg",
    "vfl wolfsburg": "Wolfsburg",
    "mainz": "Mainz",
    "fsv mainz 05": "Mainz",
    "augsburg": "Augsburg",
    "fc augsburg": "Augsburg",
    "freiburg": "Freiburg",
    "sc freiburg": "Freiburg",
    "hoffenheim": "Hoffenheim",
    "tsg hoffenheim": "Hoffenheim",
    "werder bremen": "Werder Bremen",
    "bremen": "Werder Bremen",
    "hannover": "Hannover",
    "hannover 96": "Hannover",
    "nurnberg": "Nurnberg",
    "nurnberg 1": "Nurnberg",
    "arminia bielefeld": "Arminia Bielefeld",
    "bielefeld": "Arminia Bielefeld",
    "bochum": "Bochum",
    "vfl bochum": "Bochum",
    "greuther furth": "Greuther Furth",
    "furth": "Greuther Furth",
    "heidenheim": "Heidenheim",
    "1 fc heidenheim": "Heidenheim",
    "darmstadt": "Darmstadt",
    "sv darmstadt 98": "Darmstadt",
    "st pauli": "St Pauli",
    "holstein kiel": "Holstein Kiel",
    "kiel": "Holstein Kiel",
    "dusseldorf": "Dusseldorf",
    "fortuna dusseldorf": "Dusseldorf",
    # Francia
    "paris sg": "Paris SG",
    "paris saint-germain": "Paris SG",
    "paris saint germain": "Paris SG",
    "psg": "Paris SG",
    "marseille": "Marseille",
    "olympique marseille": "Marseille",
    "lyon": "Lyon",
    "olympique lyonnais": "Lyon",
    "st etienne": "St Etienne",
    "saint-etienne": "St Etienne",
    "saint etienne": "St Etienne",
    "monaco": "Monaco",
    "as monaco": "Monaco",
    "lille": "Lille",
    "losc lille": "Lille",
    "nice": "Nice",
    "ogc nice": "Nice",
    "rennes": "Rennes",
    "stade rennais": "Rennes",
    "nantes": "Nantes",
    "bordeaux": "Bordeaux",
    "girondins bordeaux": "Bordeaux",
    "toulouse": "Toulouse",
    "strasbourg": "Strasbourg",
    "montpellier": "Montpellier",
    "reims": "Reims",
    "angers": "Angers",
    "brest": "Brest",
    "lens": "Lens",
    "lens 1": "Lens",
    "metz": "Metz",
    "lorient": "Lorient",
    "clermont": "Clermont",
    "clermont foot": "Clermont",
    "ajaccio": "Ajaccio",
    "ac ajaccio": "Ajaccio",
    "le havre": "Le Havre",
    "auxerre": "Auxerre",
    "troyes": "Troyes",
    "dijon": "Dijon",
    "nimes": "Nimes",
    "caen": "Caen",
    "nancy": "Nancy",
    "amiens": "Amiens",
    "guingamp": "Guingamp",
    # Paises Bajos
    "psv": "PSV",
    "psv eindhoven": "PSV",
    "az": "AZ Alkmaar",
    "az alkmaar": "AZ Alkmaar",
    "ajax": "Ajax",
    "feyenoord": "Feyenoord",
    "twente": "Twente",
    "fc twente": "Twente",
    "utrecht": "Utrecht",
    "fc utrecht": "Utrecht",
    "vitesse": "Vitesse",
    "vitesse arnhem": "Vitesse",
    "groningen": "Groningen",
    "fc groningen": "Groningen",
    "heerenveen": "Heerenveen",
    "sc heerenveen": "Heerenveen",
    "zwolle": "Zwolle",
    "pec zwolle": "Zwolle",
    "sparta rotterdam": "Sparta Rotterdam",
    "willem ii": "Willem II",
    "heracles": "Heracles",
    "heracles almelo": "Heracles",
    "fortuna sittard": "Fortuna Sittard",
    "cambuur": "Cambuur",
    "sc cambuur": "Cambuur",
    "excelsior": "Excelsior",
    "sbv excelsior": "Excelsior",
    "den haag": "Den Haag",
    "ado den haag": "Den Haag",
    "nac breda": "NAC Breda",
    "nec": "NEC Nijmegen",
    "nec nijmegen": "NEC Nijmegen",
    "venlo": "Venlo",
    "vvv venlo": "Venlo",
    "roda jc": "Roda JC",
    "emmen": "Emmen",
    "fc emmen": "Emmen",
    "volendam": "Volendam",
    "fc volendam": "Volendam",
    "almere city": "Almere City",
    "go ahead eagles": "Go Ahead Eagles",
    # Portugal
    "sp lisbon": "Sp Lisbon",
    "sporting lisbon": "Sp Lisbon",
    "sporting cp": "Sp Lisbon",
    "porto": "Porto",
    "fc porto": "Porto",
    "benfica": "Benfica",
    "sl benfica": "Benfica",
    "braga": "Braga",
    "sc braga": "Braga",
    "vitoria": "Vitoria",
    "vitoria guimaraes": "Vitoria",
    "guimaraes": "Vitoria",
    "desportivo chaves": "Chaves",
    "chaves": "Chaves",
    "gd chaves": "Chaves",
    "pacos ferreira": "Pacos Ferreira",
    "pacos de ferreira": "Pacos Ferreira",
    "rio ave": "Rio Ave",
    "rio ave fc": "Rio Ave",
    "santa clara": "Santa Clara",
    "cd santa clara": "Santa Clara",
    "maritimo": "Maritimo",
    "cs maritimo": "Maritimo",
    "setubal": "Setubal",
    "vitoria setubal": "Setubal",
    "estoril": "Estoril",
    "gd estoril praia": "Estoril",
    "boavista": "Boavista",
    "boavista fc": "Boavista",
    "gil vicente": "Gil Vicente",
    "moreirense": "Moreirense",
    "nacional": "Nacional",
    "cd nacional": "Nacional",
    "portimonense": "Portimonense",
    "tondela": "Tondela",
    "cd tondela": "Tondela",
    "vizela": "Vizela",
    "fc vizela": "Vizela",
    "arouca": "Arouca",
    "fc arouca": "Arouca",
    "casa pia": "Casa Pia",
    "casa pia ac": "Casa Pia",
    "estrela": "Estrela",
    "estrela amadora": "Estrela",
    "famalicao": "Famalicao",
    "fc famalicao": "Famalicao",
    "farense": "Farense",
    "sc farrense": "Farense",
    "avs": "AVS",
    # Belgica
    "anderlecht": "Anderlecht",
    "rsc anderlecht": "Anderlecht",
    "club brugge": "Club Brugge",
    "brugge": "Club Brugge",
    "club brugge kv": "Club Brugge",
    "cercle brugge": "Cercle Brugge",
    "cercle brugge ksv": "Cercle Brugge",
    "standard": "Standard",
    "standard liege": "Standard",
    "genk": "Genk",
    "krc genk": "Genk",
    "gent": "Gent",
    "kaa gent": "Gent",
    "charleroi": "Charleroi",
    "sporting charleroi": "Charleroi",
    "antwerp": "Antwerp",
    "royal antwerp": "Antwerp",
    "kortrijk": "Kortrijk",
    "kv kortrijk": "Kortrijk",
    "mechelen": "Mechelen",
    "kv mechelen": "Mechelen",
    "eupen": "Eupen",
    "kas eupen": "Eupen",
    "sint-truiden": "Sint-Truiden",
    "stvv": "Sint-Truiden",
    "waregem": "Waregem",
    "zulte waregem": "Waregem",
    "mouscron": "Mouscron",
    "royal excel mouscron": "Mouscron",
    "beerschot": "Beerschot",
    "beerschot va": "Beerschot",
    "seraing": "Seraing",
    "rfc seraing": "Seraing",
    "westerlo": "Westerlo",
    "kvc westerlo": "Westerlo",
    "oh leuven": "OH Leuven",
    "oud-heverlee leuven": "OH Leuven",
    "union sg": "Union SG",
    "union saint-gilloise": "Union SG",
    "rwdm": "RWDM",
    "rwd molenbeek": "RWDM",
    "dender": "Dender",
    "dender eh": "Dender",
    "oostende": "Oostende",
    "kv oostende": "Oostende",
    # Turquia
    "basaksehir": "Basaksehir",
    "istanbul basaksehir": "Basaksehir",
    "buyuksehir": "Basaksehir",
    "istanbul buyuksehir": "Basaksehir",
    "fenerbahce": "Fenerbahce",
    "galatasaray": "Galatasaray",
    "besiktas": "Besiktas",
    "trabzonspor": "Trabzonspor",
    "bursaspor": "Bursaspor",
    "konyaspor": "Konyaspor",
    "kayserispor": "Kayserispor",
    "sivasspor": "Sivasspor",
    "antalyaspor": "Antalyaspor",
    "alanyaspor": "Alanyaspor",
    "kasimpasa": "Kasimpasa",
    "goztepe": "Goztepe",
    "rizespor": "Rizespor",
    "caykur rizespor": "Rizespor",
    "gaziantep": "Gaziantep",
    "gaziantepspor": "Gaziantep",
    "gaziantep fk": "Gaziantep",
    "yeni malatyaspor": "Yeni Malatyaspor",
    "malatyaspor": "Yeni Malatyaspor",
    "hatayspor": "Hatayspor",
    "karagumruk": "Karagumruk",
    "fatih karagumruk": "Karagumruk",
    "istanbulspor": "Istanbulspor",
    "giresunspor": "Giresunspor",
    "umraniyespor": "Umraniyespor",
    "pendikspor": "Pendikspor",
    "samsunspor": "Samsunspor",
    "eyupspor": "Eyupspor",
    "bodrum": "Bodrum",
    "bodrumspor": "Bodrum",
    "kocaelispor": "Kocaelispor",
    "ankaragucu": "Ankaragucu",
    "mke ankaragucu": "Ankaragucu",
    "genclerbirligi": "Genclerbirligi",
    "erzurumspor": "Erzurumspor",
    "erzurum bb": "Erzurumspor",
    "osmanlispor": "Osmanlispor",
    "adanaspor": "Adanaspor",
    "denizlispor": "Denizlispor",
    "altay": "Altay",
    "adana demirspor": "Adana Demirspor",
    # Escocia
    "celtic": "Celtic",
    "rangers": "Rangers",
    "aberdeen": "Aberdeen",
    "hearts": "Hearts",
    "heart of midlothian": "Hearts",
    "hibernian": "Hibernian",
    "hibernian fc": "Hibernian",
    "dundee": "Dundee",
    "dundee utd": "Dundee United",
    "dundee united": "Dundee United",
    "motherwell": "Motherwell",
    "kilmarnock": "Kilmarnock",
    "st johnstone": "St Johnstone",
    "st mirren": "St Mirren",
    "livingston": "Livingston",
    "ross county": "Ross County",
    "hamilton": "Hamilton",
    "hamilton academical": "Hamilton",
    "partick": "Partick Thistle",
    "partick thistle": "Partick Thistle",
    "st mirren fc": "St Mirren",
    # Variantes/abreviaturas que publica la fuente en algunas temporadas.
    "for sittard": "Fortuna Sittard",
    "nijmegen": "NEC Nijmegen",
    "roda": "Roda JC",
    "waalwijk": "RKC Waalwijk",
    "graafschap": "De Graafschap",
    "st truiden": "Sint-Truiden",
    "st gilloise": "Union SG",
    "oud heverlee leuven": "OH Leuven",
    "sp braga": "Braga",
    "vallecano": "Rayo Vallecano",
    "santander": "Racing Santander",
    "buyuksehyr": "Basaksehir",
    "goztep": "Goztepe",
    "ad demirspor": "Adana Demirspor",
    "preussen munster": "Preußen Münster",
    "wurzburger kickers": "Würzburger Kickers",
    "bristol rvs": "Bristol Rovers",
    "peterboro": "Peterborough",
    "waasland beveren": "Beveren",
}

REQUIRED_COLUMNS = ("Div", "Date", "HomeTeam", "AwayTeam", "FTHG", "FTAG")

# Columnas de cuotas. El primer nombre disponible gana; los nombres PP* son la
# nomenclatura nueva de Pinnacle que aparece en 2026/27.
ODDS_COLUMNS: dict[str, tuple[str, ...]] = {
    "b365_open_h": ("B365H",),
    "b365_open_d": ("B365D",),
    "b365_open_a": ("B365A",),
    "b365_close_h": ("B365CH",),
    "b365_close_d": ("B365CD",),
    "b365_close_a": ("B365CA",),
    "b365_ou_open_over": ("B365>2.5",),
    "b365_ou_open_under": ("B365<2.5",),
    "b365_ou_close_over": ("B365C>2.5",),
    "b365_ou_close_under": ("B365C<2.5",),
    "pin_open_h": ("PSH", "PPH"),
    "pin_open_d": ("PSD", "PPD"),
    "pin_open_a": ("PSA", "PPA"),
    "pin_close_h": ("PSCH", "PPCH"),
    "pin_close_d": ("PSCD", "PPCD"),
    "pin_close_a": ("PSCA", "PPCA"),
    "pin_ou_open_over": ("P>2.5", "PP>2.5"),
    "pin_ou_open_under": ("P<2.5", "PP<2.5"),
    "pin_ou_close_over": ("PC>2.5", "PPC>2.5"),
    "pin_ou_close_under": ("PC<2.5", "PPC<2.5"),
    "ah_line_open": ("AHh",),
    "ah_line_close": ("AHCh",),
    "b365_ah0_open_h": ("B365AHH",),
    "b365_ah0_open_a": ("B365AHA",),
    "b365_ah0_close_h": ("B365CAHH",),
    "b365_ah0_close_a": ("B365CAHA",),
    "pin_ah0_open_h": ("PAHH",),
    "pin_ah0_open_a": ("PAHA",),
    "pin_ah0_close_h": ("PCAHH",),
    "pin_ah0_close_a": ("PCAHA",),
}

logger = logging.getLogger("fetch_data")


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------
def normalize_team_key(name: str) -> str:
    """Clave de comparacion: minusculas, sin acentos, sin puntuacion."""
    s = unicodedata.normalize("NFKD", str(name))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.casefold()
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


# Las claves del diccionario se normalizan una sola vez para que la busqueda
# funcione con apostrofes, guiones y acentos (p.ej. "Nott'm Forest").
TEAM_ALIASES = {normalize_team_key(k): v for k, v in TEAM_ALIASES.items()}


def canonical_team(name: str) -> str:
    raw = re.sub(r"\s+", " ", str(name).replace("\xa0", " ")).strip()
    key = normalize_team_key(raw)
    return TEAM_ALIASES.get(key, raw)


def _first_available(df: pd.DataFrame, names: Iterable[str]) -> pd.Series:
    out = pd.Series(np.nan, index=df.index, dtype=object)
    for name in names:
        if name in df.columns:
            out = out.where(out.notna(), df[name])
    return out


def _to_number(series: pd.Series) -> pd.Series:
    return pd.to_numeric(
        series.astype("string").str.replace(",", ".", regex=False),
        errors="coerce",
    )


def _to_odds(series: pd.Series) -> pd.Series:
    values = _to_number(series)
    # Cuotas validas de mercado; 0 o vacias son "sin dato".
    return values.where(values >= 1.01)


def _to_goals(series: pd.Series) -> pd.Series:
    return pd.to_numeric(series, errors="coerce").astype("Int64")


def _parse_dates(series: pd.Series) -> pd.Series:
    text = series.astype("string").str.strip()
    parsed = pd.to_datetime(text, format="%d/%m/%Y", errors="coerce")
    missing = parsed.isna()
    if missing.any():
        alt = pd.to_datetime(text[missing], format="%d/%m/%y", errors="coerce")
        parsed = parsed.copy()
        parsed.loc[missing] = alt
    return parsed


def _select_dnb(
    df: pd.DataFrame,
    line: pd.Series,
    ah_h: pd.Series,
    ah_a: pd.Series,
    o_h: pd.Series,
    o_d: pd.Series,
    o_a: pd.Series,
) -> tuple[pd.Series, pd.Series, pd.Series]:
    """Usa AH 0.0 real cuando existe; si no, reconstruye desde 1X2."""
    recon_h, recon_a = dnb_odds_from_1x2(o_h, o_d, o_a)
    recon_h = np.asarray(recon_h, dtype=float)
    recon_a = np.asarray(recon_a, dtype=float)
    # En favoritos extremos la reconstruccion con margen completo puede dar
    # cuotas < 1. Se truncan a 1.01 (cuota minima valida). Esos picks quedan
    # fuera del filtro 1.30-4.50 de todos modos.
    recon_h = np.where(np.isfinite(recon_h), np.maximum(recon_h, 1.01), np.nan)
    recon_a = np.where(np.isfinite(recon_a), np.maximum(recon_a, 1.01), np.nan)
    is_zero = pd.to_numeric(line, errors="coerce").eq(0).fillna(False)
    valid_ah = (is_zero & ah_h.notna() & ah_a.notna()).to_numpy(dtype=bool)
    has_recon = np.isfinite(recon_h) & np.isfinite(recon_a)
    h = ah_h.where(valid_ah, recon_h)
    a = ah_a.where(valid_ah, recon_a)
    source = pd.Series(
        np.where(valid_ah, "ah0", np.where(has_recon, "1x2", "missing")),
        index=df.index,
    )
    return h, a, source


# ---------------------------------------------------------------------------
# Descarga
# ---------------------------------------------------------------------------
def _load_manifest() -> dict:
    if MANIFEST_PATH.exists():
        try:
            return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            logger.warning("manifest.json corrupto; se reconstruye")
    return {"generated_at": None, "files": {}}


def _download_one(season: str, div: str, force: bool) -> tuple[str, str, str, bool]:
    """Devuelve (season, div, texto_csv, descargado_ahora).

    `season` es la etiqueta legible ("2024/25"); el codigo de la fuente se
    obtiene de SEASONS.
    """
    code = SEASONS[season]
    dest = RAW_DIR / code / f"{div}.csv"
    if dest.exists() and not force:
        text = _decode_csv(dest.read_bytes())
        if _valid_csv_text(text):
            return season, div, text, False
        logger.warning("cache invalida para %s/%s; se descarga de nuevo", season, div)

    url = BASE_URL.format(season=code, div=div)
    last_error: Exception | None = None
    for attempt in range(1, 6):
        try:
            response = requests.get(
                url,
                timeout=45,
                headers={"User-Agent": USER_AGENT, "Accept": "text/csv,*/*"},
            )
            if response.status_code == 404:
                raise FileNotFoundError(f"404 {url}")
            response.raise_for_status()
            text = _decode_csv(response.content)
            if not _valid_csv_text(text):
                raise ValueError(f"CSV invalido: {url}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(".csv.tmp")
            tmp.write_text(text, encoding="utf-8")
            tmp.replace(dest)
            return season, div, text, True
        except Exception as exc:  # noqa: BLE001 - se reintenta cualquier fallo de red
            last_error = exc
            if isinstance(exc, FileNotFoundError):
                break
            sleep_s = min(2 ** (attempt - 1), 8)
            logger.warning(
                "fallo %s/%s intento %d/5: %s (reintento en %ss)",
                season,
                div,
                attempt,
                exc,
                sleep_s,
            )
            time.sleep(sleep_s)
    raise RuntimeError(f"No se pudo descargar {season}/{div}: {last_error}")


def _decode_csv(content: bytes) -> str:
    """La fuente es UTF-8, pero algunos archivos historicos usan cp1252."""
    try:
        return content.decode("utf-8-sig")
    except UnicodeDecodeError:
        return content.decode("cp1252")


def _valid_csv_text(text: str) -> bool:
    if not text or len(text) < 200:
        return False
    header = text.splitlines()[0].lstrip("\ufeff")
    return all(col in header for col in REQUIRED_COLUMNS)


def download_all(
    seasons: dict[str, str], leagues: dict[str, dict], force: bool = False, workers: int = 6
) -> dict[tuple[str, str], str]:
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    tasks = [(season, div) for season in seasons for div in leagues]
    results: dict[tuple[str, str], str] = {}
    downloaded = 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(_download_one, season, div, force): (season, div)
            for season, div in tasks
        }
        for future in as_completed(futures):
            season, div = futures[future]
            try:
                _, _, text, fresh = future.result()
            except Exception as exc:  # noqa: BLE001
                logger.error("ERROR %s/%s: %s", season, div, exc)
                raise
            results[(season, div)] = text
            if fresh:
                downloaded += 1
                logger.info("descargado %s/%s", season, div)
    logger.info(
        "cache: %d archivos listos (%d descargados en esta corrida)",
        len(results),
        downloaded,
    )
    return results


def _update_manifest(
    results: dict[tuple[str, str], str], seasons: dict[str, str], leagues: dict[str, dict]
) -> None:
    manifest = _load_manifest()
    files = manifest.setdefault("files", {})
    for (label, div), text in results.items():
        code = seasons[label]
        key = f"{code}/{div}"
        files[key] = {
            "season": label,
            "season_code": code,
            "div": div,
            "league": leagues[div]["name"],
            "url": BASE_URL.format(season=code, div=div),
            "bytes": len(text.encode("utf-8")),
            "rows": max(len(text.splitlines()) - 1, 0),
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "cached_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
    manifest["generated_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    manifest["source"] = "football-data.co.uk"
    MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    MANIFEST_PATH.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )


# ---------------------------------------------------------------------------
# Normalizacion
# ---------------------------------------------------------------------------
def parse_season(season: str, div: str, text: str) -> pd.DataFrame:
    df = pd.read_csv(io.StringIO(text), dtype=str, encoding="utf-8-sig")
    df.columns = [str(c).replace("\ufeff", "").strip() for c in df.columns]
    missing = [c for c in REQUIRED_COLUMNS if c not in df.columns]
    if missing:
        raise ValueError(f"{season}/{div}: faltan columnas {missing}")

    df = df.copy()
    df["league"] = div
    df["season"] = season
    df["date"] = _parse_dates(df["Date"])
    df["home"] = df["HomeTeam"].map(canonical_team)
    df["away"] = df["AwayTeam"].map(canonical_team)
    df["fthg"] = _to_goals(df["FTHG"])
    df["ftag"] = _to_goals(df["FTAG"])
    df["ftr"] = df["FTR"].astype("string").str.upper().str.strip()
    if "Time" in df.columns:
        df["kickoff"] = df["Time"].astype("string").str.strip()
    else:
        df["kickoff"] = pd.NA

    for name, candidates in ODDS_COLUMNS.items():
        raw = _first_available(df, candidates)
        # Las lineas de handicap incluyen 0 y valores negativos: no son cuotas.
        df[name] = _to_number(raw) if name.startswith("ah_line") else _to_odds(raw)

    # DNB: AH 0.0 real si existe, si no reconstruccion desde 1X2.
    df["b365_dnb_open_h"], df["b365_dnb_open_a"], df["b365_dnb_open_src"] = _select_dnb(
        df,
        df["ah_line_open"],
        df["b365_ah0_open_h"],
        df["b365_ah0_open_a"],
        df["b365_open_h"],
        df["b365_open_d"],
        df["b365_open_a"],
    )
    df["b365_dnb_close_h"], df["b365_dnb_close_a"], df["b365_dnb_close_src"] = _select_dnb(
        df,
        df["ah_line_close"],
        df["b365_ah0_close_h"],
        df["b365_ah0_close_a"],
        df["b365_close_h"],
        df["b365_close_d"],
        df["b365_close_a"],
    )
    df["pin_dnb_open_h"], df["pin_dnb_open_a"], df["pin_dnb_open_src"] = _select_dnb(
        df,
        df["ah_line_open"],
        df["pin_ah0_open_h"],
        df["pin_ah0_open_a"],
        df["pin_open_h"],
        df["pin_open_d"],
        df["pin_open_a"],
    )
    df["pin_dnb_close_h"], df["pin_dnb_close_a"], df["pin_dnb_close_src"] = _select_dnb(
        df,
        df["ah_line_close"],
        df["pin_ah0_close_h"],
        df["pin_ah0_close_a"],
        df["pin_close_h"],
        df["pin_close_d"],
        df["pin_close_a"],
    )

    keep = [
        "league",
        "season",
        "date",
        "kickoff",
        "home",
        "away",
        "fthg",
        "ftag",
        "ftr",
    ] + list(ODDS_COLUMNS.keys()) + [
        "b365_dnb_open_h",
        "b365_dnb_open_a",
        "b365_dnb_open_src",
        "b365_dnb_close_h",
        "b365_dnb_close_a",
        "b365_dnb_close_src",
        "pin_dnb_open_h",
        "pin_dnb_open_a",
        "pin_dnb_open_src",
        "pin_dnb_close_h",
        "pin_dnb_close_a",
        "pin_dnb_close_src",
    ]
    out = df[keep].copy()
    out["fthg"] = out["fthg"].astype("Int64")
    out["ftag"] = out["ftag"].astype("Int64")
    out = out.dropna(subset=["date", "home", "away", "fthg", "ftag"])
    out = out[out["home"].str.len().gt(0) & out["away"].str.len().gt(0)]
    # Coherencia basica: FTR debe coincidir con los goles cuando existe.
    computed = pd.Series(
        np.where(
            out["fthg"] > out["ftag"], "H", np.where(out["fthg"] < out["ftag"], "A", "D")
        ),
        index=out.index,
    )
    ftr = out["ftr"].astype("string")
    bad_ftr = (
        ftr.notna() & ftr.ne("") & ftr.ne(computed.astype("string"))
    ).fillna(False)
    if bad_ftr.any():
        logger.warning("%s/%s: %d filas con FTR incoherente (se conserva FTHG/FTAG)", season, div, int(bad_ftr.sum()))
    out = out.drop(columns=["ftr"])
    out["date"] = pd.to_datetime(out["date"]).dt.normalize()
    out["season"] = out["season"].astype("category")
    out["league"] = out["league"].astype("category")
    return out.sort_values(["date", "kickoff", "home", "away"]).reset_index(drop=True)


def build_dataset(
    results: dict[tuple[str, str], str], seasons: dict[str, str], leagues: dict[str, dict]
) -> pd.DataFrame:
    frames = []
    for season in seasons:
        for div in leagues:
            key = (season, div)
            if key not in results:
                continue
            frames.append(parse_season(season, div, results[key]))
    if not frames:
        raise RuntimeError("No hay datos para normalizar")
    df = pd.concat(frames, ignore_index=True)
    df = df.sort_values(["league", "date", "kickoff", "home", "away"]).reset_index(drop=True)
    # Un mismo partido no debe aparecer dos veces en la misma liga/temporada.
    dup = df.duplicated(subset=["league", "season", "date", "home", "away"], keep=False)
    if dup.any():
        logger.warning("Eliminando %d filas duplicadas", int(dup.sum()))
        df = df[~dup].reset_index(drop=True)
    return df


def _pct(series_valid: pd.Series, total: int) -> float:
    return round(100.0 * int(series_valid.sum()) / total, 2) if total else 0.0


def build_coverage(df: pd.DataFrame) -> dict:
    coverage: dict[str, dict] = {}
    for div, group in df.groupby("league", observed=True):
        total = len(group)
        open_1x2 = group[["b365_open_h", "b365_open_d", "b365_open_a"]].notna().all(axis=1)
        close_1x2 = group[["b365_close_h", "b365_close_d", "b365_close_a"]].notna().all(axis=1)
        pin_open_1x2 = group[["pin_open_h", "pin_open_d", "pin_open_a"]].notna().all(axis=1)
        pin_close_1x2 = group[["pin_close_h", "pin_close_d", "pin_close_a"]].notna().all(axis=1)
        ou_open = group[["b365_ou_open_over", "b365_ou_open_under"]].notna().all(axis=1)
        ou_close = group[["b365_ou_close_over", "b365_ou_close_under"]].notna().all(axis=1)
        pin_ou_open = group[["pin_ou_open_over", "pin_ou_open_under"]].notna().all(axis=1)
        pin_ou_close = group[["pin_ou_close_over", "pin_ou_close_under"]].notna().all(axis=1)
        dnb_close = group[["b365_dnb_close_h", "b365_dnb_close_a"]].notna().all(axis=1)
        coverage[str(div)] = {
            "league": LEAGUES[str(div)]["name"],
            "country": LEAGUES[str(div)]["country"],
            "group": LEAGUES[str(div)]["group"],
            "matches": total,
            "teams": int(pd.concat([group["home"], group["away"]]).nunique()),
            "seasons": sorted(group["season"].astype(str).unique().tolist()),
            "date_min": group["date"].min().strftime("%Y-%m-%d"),
            "date_max": group["date"].max().strftime("%Y-%m-%d"),
            "pct_b365_open_1x2": _pct(open_1x2, total),
            "pct_b365_close_1x2": _pct(close_1x2, total),
            "pct_pin_open_1x2": _pct(pin_open_1x2, total),
            "pct_pin_close_1x2": _pct(pin_close_1x2, total),
            "pct_b365_ou_open": _pct(ou_open, total),
            "pct_b365_ou_close": _pct(ou_close, total),
            "pct_pin_ou_open": _pct(pin_ou_open, total),
            "pct_pin_ou_close": _pct(pin_ou_close, total),
            "pct_b365_dnb_close": _pct(dnb_close, total),
            "dnb_close_ah0_pct": _pct(group["b365_dnb_close_src"].eq("ah0"), total),
            "dnb_close_reconstructed_pct": _pct(group["b365_dnb_close_src"].eq("1x2"), total),
        }
    coverage["_global"] = {
        "leagues": len(coverage),
        "matches": int(len(df)),
        "teams": int(pd.concat([df["home"], df["away"]]).nunique()),
        "date_min": df["date"].min().strftime("%Y-%m-%d"),
        "date_max": df["date"].max().strftime("%Y-%m-%d"),
        "seasons": sorted(df["season"].astype(str).unique().tolist()),
    }
    return coverage


# ---------------------------------------------------------------------------
# API publica
# ---------------------------------------------------------------------------
def ensure_dataset(
    force: bool = False,
    seasons: dict[str, str] | None = None,
    leagues: dict[str, dict] | None = None,
    workers: int = 6,
) -> pd.DataFrame:
    """Descarga (si hace falta), normaliza y cachea el dataset."""
    seasons = seasons or SEASONS
    leagues = leagues or LEAGUES
    PROCESSED_DIR.mkdir(parents=True, exist_ok=True)
    results = download_all(seasons, leagues, force=force, workers=workers)
    _update_manifest(results, seasons, leagues)
    df = build_dataset(results, seasons, leagues)
    parquet_path = PROCESSED_DIR / "matches.parquet"
    df.to_parquet(parquet_path, index=False)
    coverage = build_coverage(df)
    (PROCESSED_DIR / "coverage.json").write_text(
        json.dumps(coverage, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    logger.info("dataset normalizado: %d partidos -> %s", len(df), parquet_path)
    return df


def load_dataset(refresh: bool = False) -> pd.DataFrame:
    """Carga el parquet normalizado; si no existe (o refresh=True), lo genera."""
    path = PROCESSED_DIR / "matches.parquet"
    if refresh or not path.exists():
        return ensure_dataset(force=False)
    df = pd.read_parquet(path)
    df["date"] = pd.to_datetime(df["date"]).dt.normalize()
    return df


def print_coverage(coverage: dict) -> None:
    print("\nCOBERTURA DE DATOS (football-data.co.uk)")
    header = (
        f"{'Liga':<5} {'Nombre':<24} {'Part.':>7} {'Equip.':>7} "
        f"{'B365 1X2':>9} {'B365 OU':>8} {'Pin 1X2':>8} {'Pin OU':>7} {'DNB':>7} {'AH0':>6}"
    )
    print(header)
    print("-" * len(header))
    for div, row in coverage.items():
        if div == "_global":
            continue
        print(
            f"{div:<5} {row['league'][:24]:<24} {row['matches']:>7} {row['teams']:>7} "
            f"{row['pct_b365_close_1x2']:>8.1f}% {row['pct_b365_ou_close']:>7.1f}% "
            f"{row['pct_pin_close_1x2']:>7.1f}% {row['pct_pin_ou_close']:>6.1f}% "
            f"{row['pct_b365_dnb_close']:>6.1f}% {row['dnb_close_ah0_pct']:>5.1f}%"
        )
    g = coverage["_global"]
    print(
        f"\nTotal: {g['matches']} partidos, {g['teams']} equipos, "
        f"{g['date_min']} a {g['date_max']} ({len(g['seasons'])} temporadas)"
    )


def _parse_list_arg(value: str | None, mapping: dict[str, object]) -> dict:
    if not value:
        return dict(mapping)
    wanted = {v.strip() for v in value.split(",") if v.strip()}
    by_code = {v: k for k, v in SEASONS.items()}
    out = {}
    for item in wanted:
        if item in mapping:
            out[item] = mapping[item]
        elif item in by_code and by_code[item] in mapping:
            out[by_code[item]] = mapping[by_code[item]]
        else:
            raise SystemExit(f"Valor no reconocido: {item}")
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--force", action="store_true", help="ignorar cache y descargar todo")
    parser.add_argument("--leagues", help="lista separada por comas, p.ej. E0,SP1,E1")
    parser.add_argument("--seasons", help="lista separada por comas, p.ej. 2024/25,2025/26")
    parser.add_argument("--workers", type=int, default=6, help="descargas concurrentes (default 6)")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.WARNING if args.quiet else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    seasons = _parse_list_arg(args.seasons, SEASONS)
    leagues = _parse_list_arg(args.leagues, LEAGUES)
    df = ensure_dataset(force=args.force, seasons=seasons, leagues=leagues, workers=args.workers)
    coverage = json.loads((PROCESSED_DIR / "coverage.json").read_text(encoding="utf-8"))
    print_coverage(coverage)
    seasons_in = df["season"].astype(str).nunique()
    print(
        f"\nOK: {len(df)} partidos normalizados | {seasons_in} temporadas | "
        f"{df['league'].nunique()} ligas | data/processed/matches.parquet"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
