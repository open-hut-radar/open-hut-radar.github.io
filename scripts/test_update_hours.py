#!/usr/bin/env python3
"""Prove delle regole di lettura delle date, con frasi vere prese dai siti dei rifugi.
Avvio: python3 scripts/test_update_hours.py"""
import datetime as dt
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import update_hours as u  # noqa: E402

u.TODAY = dt.date(2027, 1, 1)


class Regole(unittest.TestCase):
    def test_attualmente_chiuso(self):
        e = u.read_official("Attualmente chiuso. Riapertura per la stagione estiva 2027.", "sat")
        self.assertEqual(e["adesso"], "chiuso")
        self.assertEqual(e["periodi"], [])

    def test_chiuso_ristrutturazione(self):
        self.assertEqual(u.read_official("Chiuso per prossima ristrutturazione", "sat")["adesso"], "chiuso")

    def test_chiusura_separata_dalle_aperture(self):
        e = u.read_official("Aperto tutti i giorni dal 20/06 al 20/09/2026, poi nei fine settimana di meteo favorevole.\n"
                            "Chiuso dal 09/12/2026 al 25/12/2026.\n"
                            "Meteo permettendo aperto tutti i giorni dal 26/12/2026 al 06/01/2027.", "sat")
        self.assertIn({"apertura": "2026-12-26", "chiusura": "2027-01-06"}, e["periodi"])
        self.assertEqual(e["chiusure"], [{"apertura": "2026-12-09", "chiusura": "2026-12-25"}])
        self.assertNotIn({"apertura": "2026-12-09", "chiusura": "2026-12-25"}, e["periodi"])

    def test_anno_a_due_cifre(self):
        e = u.read_official("Aperto dal 26/12 al 06/01/27 tutti i giorni, meteo e condizioni neve permettendo.", "sat")
        self.assertEqual(e["periodi"], [{"apertura": "2026-12-26", "chiusura": "2027-01-06"}])

    def test_due_stagioni(self):
        e = u.read_official("Aperto tutti i giorni dal 01/06/2026 al 02/11/2026. Prima e dopo tali date, tutti i fine settimana "
                            "di bel tempo, vacanze di Natale (dal 27 dicembre 2026 al 6 gennaio 2027) e i ponti.", "sat")
        self.assertIn({"apertura": "2026-12-27", "chiusura": "2027-01-06"}, e["periodi"])

    def test_senza_date_ne_stato(self):
        self.assertIsNone(u.read_official("Tutti i fine settimana meteo permettendo.", "sat"))

    def test_stagione_estiva(self):
        self.assertEqual(u.rule_based("Il rifugio è aperto dal 20 giugno al 20 settembre")[0],
                         [{"apertura": "2027-06-20", "chiusura": "2027-09-20"}])

    def test_feed_instagram_ignorato(self):
        page = ('<main><h1>Rifugio Roda di Vael</h1><p>Posti letto 40</p></main>'
                '<div id="sb_instagram" class="sbi"><div class="sbi_item"><p>Dal 27 dicembre al 6 gennaio saremo aperti!</p>'
                '<br><img src="x"></div></div><footer><p>Aperto dal 20 giugno al 20 settembre</p></footer>')
        text = u.html_to_text(page)
        self.assertNotIn("27 dicembre", text)
        self.assertIn("20 giugno", text)  # il resto della pagina si legge ancora

    def test_chiuso_in_pagina(self):
        self.assertEqual(u.declared_state("Il rifugio è attualmente chiuso, riapre a giugno")[0], "chiuso")
        self.assertIsNone(u.declared_state("Sentieri chiusi per frana"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
