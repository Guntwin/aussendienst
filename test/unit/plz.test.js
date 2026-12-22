'use strict';
// Unit-Tests für die offline PLZ-Vorsilben -> Bundesland-Zuordnung (v0.8.4).
// Prüft: eindeutige Vorsilben, Grenze-Vorsilben (mehrere Kandidaten),
// ungültige PLZ, und dass alle Slugs zu den BUNDESLAENDER-Slugs passen.
const test = require('node:test');
const assert = require('node:assert');
const { slugsForPlz, PLZ_PREFIXES, PLZ_REGIONS_3DIGIT } = require('../../src/core/plz');
const { BUNDESLAENDER } = require('../../src/main/services');

const KNOWN_SLUGS = new Set(BUNDESLAENDER.map((b) => b.slug));

test('slugsForPlz: eindeutige Vorsilben (einfache Fälle)', () => {
  assert.deepStrictEqual(slugsForPlz('99423'), ['thueringen'], '99xxx = Thüringen (Weimar)');
  assert.deepStrictEqual(slugsForPlz('99510'), ['thueringen'], '99xxx = Thüringen (Apolda)');
  assert.deepStrictEqual(slugsForPlz('98693'), ['thueringen'], '98xxx = Thüringen');
  assert.deepStrictEqual(slugsForPlz('06628'), ['sachsen-anhalt'], '06xxx = Sachsen-Anhalt (Bad Kösen)');
  assert.deepStrictEqual(slugsForPlz('01067'), ['sachsen'], '01xxx = Sachsen (Dresden)');
  assert.deepStrictEqual(slugsForPlz('02943'), ['sachsen'], '02xxx = Sachsen (Bautzen)');
  assert.deepStrictEqual(slugsForPlz('04109'), ['sachsen'], '04xxx = Sachsen (Leipzig)');
  assert.deepStrictEqual(slugsForPlz('03044'), ['brandenburg'], '03xxx = Brandenburg (Cottbus)');
  assert.deepStrictEqual(slugsForPlz('08058'), ['sachsen'], '08xxx = Sachsen (Zwickau)');
  assert.deepStrictEqual(slugsForPlz('09111'), ['sachsen'], '09xxx = Sachsen (Chemnitz)');
  assert.deepStrictEqual(slugsForPlz('10115'), ['berlin'], '10xxx = Berlin');
  assert.deepStrictEqual(slugsForPlz('11511'), ['berlin'], '11xxx = Berlin (Bundesinstitutionen)');
  assert.deepStrictEqual(slugsForPlz('12099'), ['berlin'], '12xxx = Berlin');
  assert.deepStrictEqual(slugsForPlz('13347'), ['berlin'], '13xxx = Berlin');
  assert.deepStrictEqual(slugsForPlz('15230'), ['brandenburg'], '15xxx = Brandenburg');
  assert.deepStrictEqual(slugsForPlz('19053'), ['mecklenburg-vorpommern'], '19xxx = MV (Schwerin)');
  assert.deepStrictEqual(slugsForPlz('20095'), ['hamburg'], '20xxx = Hamburg');
  assert.deepStrictEqual(slugsForPlz('24103'), ['schleswig-holstein'], '24xxx = SH (Kiel)');
  assert.deepStrictEqual(slugsForPlz('26122'), ['niedersachsen'], '26xxx = Niedersachsen (Oldenburg)');
  assert.deepStrictEqual(slugsForPlz('29221'), ['niedersachsen'], '29xxx = Niedersachsen (Celle)');
  assert.deepStrictEqual(slugsForPlz('30167'), ['niedersachsen'], '30xxx = Niedersachsen (Hannover)');
  assert.deepStrictEqual(slugsForPlz('32756'), ['nordrhein-westfalen'], '32xxx = NRW (Detmold)');
  assert.deepStrictEqual(slugsForPlz('34117'), ['hessen'], '34xxx = Hessen (Kassel)');
  assert.deepStrictEqual(slugsForPlz('35440'), ['hessen'], '35xxx = Hessen (Gießen)');
  assert.deepStrictEqual(slugsForPlz('36039'), ['hessen'], '36xxx = Hessen (Fulda)');
  assert.deepStrictEqual(slugsForPlz('39104'), ['sachsen-anhalt'], '39xxx = Sachsen-Anhalt (Magdeburg)');
  assert.deepStrictEqual(slugsForPlz('40213'), ['nordrhein-westfalen'], '40xxx = NRW (Düsseldorf)');
  assert.deepStrictEqual(slugsForPlz('44135'), ['nordrhein-westfalen'], '44xxx = NRW (Dortmund)');
  assert.deepStrictEqual(slugsForPlz('49074'), ['niedersachsen'], '49xxx = Niedersachsen (Osnabrück)');
  assert.deepStrictEqual(slugsForPlz('50667'), ['nordrhein-westfalen'], '50xxx = NRW (Köln)');
  assert.deepStrictEqual(slugsForPlz('53111'), ['nordrhein-westfalen'], '53xxx = NRW (Bonn)');
  assert.deepStrictEqual(slugsForPlz('54290'), ['rheinland-pfalz'], '54xxx = RP (Trier)');
  assert.deepStrictEqual(slugsForPlz('55116'), ['rheinland-pfalz'], '55xxx = RP (Mainz)');
  assert.deepStrictEqual(slugsForPlz('56073'), ['rheinland-pfalz'], '56xxx = RP (Koblenz)');
  assert.deepStrictEqual(slugsForPlz('58095'), ['nordrhein-westfalen'], '58xxx = NRW (Hagen)');
  assert.deepStrictEqual(slugsForPlz('60311'), ['hessen'], '60xxx = Hessen (Frankfurt)');
  assert.deepStrictEqual(slugsForPlz('61440'), ['hessen'], '61xxx = Hessen (Offenbach)');
  assert.deepStrictEqual(slugsForPlz('63067'), ['hessen'], '63xxx = Hessen (Aschaffenburg)');
  assert.deepStrictEqual(slugsForPlz('64283'), ['hessen'], '64xxx = Hessen (Darmstadt)');
  assert.deepStrictEqual(slugsForPlz('65183'), ['hessen'], '65xxx = Hessen (Wiesbaden)');
  assert.deepStrictEqual(slugsForPlz('66111'), ['saarland'], '66xxx = Saarland (Saarbrücken)');
  assert.deepStrictEqual(slugsForPlz('67059'), ['rheinland-pfalz'], '67xxx = RP (Ludwigshafen)');
  assert.deepStrictEqual(slugsForPlz('68159'), ['baden-wuerttemberg'], '68xxx = BW (Mannheim)');
  assert.deepStrictEqual(slugsForPlz('69115'), ['baden-wuerttemberg'], '69xxx = BW (Heidelberg)');
  assert.deepStrictEqual(slugsForPlz('70173'), ['baden-wuerttemberg'], '70xxx = BW (Stuttgart)');
  assert.deepStrictEqual(slugsForPlz('76131'), ['baden-wuerttemberg'], '76xxx = BW (Karlsruhe)');
  assert.deepStrictEqual(slugsForPlz('79098'), ['baden-wuerttemberg'], '79xxx = BW (Freiburg)');
  assert.deepStrictEqual(slugsForPlz('80331'), ['bayern'], '80xxx = Bayern (München)');
  assert.deepStrictEqual(slugsForPlz('85774'), ['bayern'], '85xxx = Bayern (Umland)');
  assert.deepStrictEqual(slugsForPlz('88212'), ['baden-wuerttemberg'], '88xxx = BW (Friedrichshafen)');
  assert.deepStrictEqual(slugsForPlz('89073'), ['baden-wuerttemberg'], '89xxx = BW (Ulm)');
  assert.deepStrictEqual(slugsForPlz('90402'), ['bayern'], '90xxx = Bayern (Nürnberg)');
  assert.deepStrictEqual(slugsForPlz('93047'), ['bayern'], '93xxx = Bayern (Regensburg)');
  assert.deepStrictEqual(slugsForPlz('97070'), ['bayern'], '97xxx = Bayern (Würzburg)');
});

// v0.8.10: Grenze-Vorsilben (2-stellig mehrere Bundesländer) werden per
// 3-stelliger Region verfeinert. Die meisten 3-stelligen Regionen sind
// REIN ein Bundesland -> eindeutiger Slug. Nur Regionen, die NICHT in
// PLZ_REGIONS_3DIGIT stehen, liefern konservativ "beide" (Nutzer wählt).
//
// Nutzer-Report 04.12.2026: 07646 Laasdorf (Thüringen) triggerte das
// Nachladen von SACHSEN, weil 07xxx auf beide Bundesländer mappte.
// Tatsächlich ist 076 (Eisenberg) rein Thüringen – nur 079 ist geteilt.
test('slugsForPlz: Grenze-Vorsilben -> 3-stellige Verfeinerung (ein Bundesland)', () => {
  // 07 = Thüringen + Sachsen: 073–078 rein Thüringen (Nutzer-Fall 07646).
  assert.deepStrictEqual(slugsForPlz('07646'), ['thueringen'], '07646 Laasdorf = Thüringen (Nutzer-Fall)');
  assert.deepStrictEqual(slugsForPlz('07545'), ['thueringen'], '075 = Gera (Thüringen)');
  assert.deepStrictEqual(slugsForPlz('07743'), ['thueringen'], '077 = Jena (Thüringen)');
  assert.deepStrictEqual(slugsForPlz('07372'), ['thueringen'], '073 = Saalfeld (Thüringen)');
  // 14 = Berlin + Brandenburg: 140–143 Berlin, 144–146 Brandenburg.
  assert.deepStrictEqual(slugsForPlz('14467'), ['brandenburg'], '14467 Potsdam = Brandenburg');
  assert.deepStrictEqual(slugsForPlz('14195'), ['berlin'], '14195 Berlin = Berlin');
  // 21 = Hamburg + Niedersachsen: 210–211 Hamburg, 212–217 Niedersachsen.
  assert.deepStrictEqual(slugsForPlz('21244'), ['niedersachsen'], '212 = Buchholz (Niedersachsen)');
  assert.deepStrictEqual(slugsForPlz('21109'), ['hamburg'], '21109 Hamburg = Hamburg');
  // 22 = Hamburg + Schleswig-Holstein: 220–227 Hamburg, 228–229 SH.
  assert.deepStrictEqual(slugsForPlz('22869'), ['schleswig-holstein'], '228 = Norderstedt (SH)');
  assert.deepStrictEqual(slugsForPlz('22113'), ['hamburg'], '22113 Hamburg = Hamburg');
  // 23 = SH + MV: 230–238 SH, 239 MV.
  assert.deepStrictEqual(slugsForPlz('23936'), ['mecklenburg-vorpommern'], '239 = Wismar (MV)');
  assert.deepStrictEqual(slugsForPlz('23558'), ['schleswig-holstein'], '235 = Lübeck (SH)');
  // 25 = SH + Niedersachsen: 255 (Elmshorn) Niedersachsen, sonst SH.
  assert.deepStrictEqual(slugsForPlz('25524'), ['niedersachsen'], '255 = Elmshorn (Niedersachsen)');
  assert.deepStrictEqual(slugsForPlz('25462'), ['schleswig-holstein'], '254 = Uetersen (SH)');
  // 27 = Niedersachsen + Bremen: 275 (Bremerhaven) Bremen, sonst Niedersachsen.
  assert.deepStrictEqual(slugsForPlz('27568'), ['bremen'], '275 = Bremerhaven (Bremen)');
  assert.deepStrictEqual(slugsForPlz('27472'), ['niedersachsen'], '274 = Cuxhaven (Niedersachsen)');
  // 28 = Bremen + Niedersachsen: 281 Bremen, 282–289 Niedersachsen.
  assert.deepStrictEqual(slugsForPlz('28195'), ['bremen'], '281 = Bremen (Stadt)');
  assert.deepStrictEqual(slugsForPlz('28844'), ['niedersachsen'], '288 = Syke (Niedersachsen)');
  // 37 = Hessen + Niedersachsen: 370–374 Hessen, 375–377 Niedersachsen.
  assert.deepStrictEqual(slugsForPlz('37073'), ['hessen'], '370 = Göttingen (Hessen)');
  assert.deepStrictEqual(slugsForPlz('37602'), ['niedersachsen'], '376 = Holzminden (Niedersachsen)');
  // 38 = Niedersachsen + Sachsen-Anhalt: 381–383 Niedersachsen, 384–388 SA.
  assert.deepStrictEqual(slugsForPlz('38300'), ['niedersachsen'], '383 = Wolfsburg (Niedersachsen)');
  assert.deepStrictEqual(slugsForPlz('38855'), ['sachsen-anhalt'], '388 = Halberstadt (Sachsen-Anhalt)');
  // 51 = NRW + Rheinland-Pfalz: 515 (Friesenhagen) RP, 510–514 NRW.
  assert.deepStrictEqual(slugsForPlz('51570'), ['rheinland-pfalz'], '515 = Friesenhagen (RP)');
  assert.deepStrictEqual(slugsForPlz('51063'), ['nordrhein-westfalen'], '510 = Köln (NRW)');
  // 57 = NRW + Rheinland-Pfalz: 575 (Altenkirchen) RP, 570–574 NRW.
  assert.deepStrictEqual(slugsForPlz('57518'), ['rheinland-pfalz'], '575 = Altenkirchen (RP)');
  assert.deepStrictEqual(slugsForPlz('57072'), ['nordrhein-westfalen'], '570 = Siegen (NRW)');
});

// Regionen, die NICHT in PLZ_REGIONS_3DIGIT stehen, liefern konservativ
// "beide" (Nutzer wählt) – nie ein falsches einzelnes Bundesland.
test('slugsForPlz: Grenze-Vorsilben, nicht verfeinerte Region -> beide (konservativ)', () => {
  // 079 (Pausa-Mühltroff, Elsterberg) ist geteilt -> nicht in der Tabelle -> beide.
  assert.deepStrictEqual(slugsForPlz('07937'), ['thueringen', 'sachsen'], '079 = geteilt -> beide');
  assert.deepStrictEqual(slugsForPlz('07973'), ['thueringen', 'sachsen'], '079 = geteilt -> beide');
});

// Integrität: Alle 3-stelligen Regionen in PLZ_REGIONS_3DIGIT müssen zu
// einer Grenze-Vorsilbe (mehrere Slugs in PLZ_PREFIXES) gehören und einen
// der beiden Slugs enthalten (sonst wäre die Verfeinerung falsch).
test('PLZ_REGIONS_3DIGIT: alle Einträge verfeinern eine echte Grenze-Vorsilbe', () => {
  for (const [region, slugs] of Object.entries(PLZ_REGIONS_3DIGIT)) {
    assert.match(region, /^\d{3}$/, 'Region ist 3 Ziffern: ' + region);
    const two = region.slice(0, 2);
    const parent = PLZ_PREFIXES[two];
    assert.ok(parent, 'Vorsilbe ' + two + ' existiert in PLZ_PREFIXES');
    assert.ok(parent.length >= 2, 'Vorsilbe ' + two + ' ist eine Grenze-Vorsilbe (mehrere Slugs)');
    assert.strictEqual(slugs.length, 1, 'Region ' + region + ' verfeinert auf genau ein Bundesland');
    assert.ok(parent.includes(slugs[0]),
      'Region ' + region + ': Slug "' + slugs[0] + '" muss einer der Grenze-Kandidaten sein');
  }
});

test('slugsForPlz: ungültige / unbekannte PLZ -> leer', () => {
  assert.deepStrictEqual(slugsForPlz(null), []);
  assert.deepStrictEqual(slugsForPlz(''), []);
  assert.deepStrictEqual(slugsForPlz('abcde'), []);
  assert.deepStrictEqual(slugsForPlz('1234'), [], 'zu kurz');
  assert.deepStrictEqual(slugsForPlz('123456'), [], 'zu lang');
  assert.deepStrictEqual(slugsForPlz('00123'), [], '00 = nicht vergeben');
  assert.deepStrictEqual(slugsForPlz('05123'), [], '05 = Reserve');
  assert.deepStrictEqual(slugsForPlz('43123'), [], '43 = Reserve');
  assert.deepStrictEqual(slugsForPlz('62123'), [], '62 = Reserve (IPZ Frankfurt)');
  // Mit Leerzeichen/Umbrüchen (CSV-Import-Reste) -> trimmen.
  assert.deepStrictEqual(slugsForPlz(' 99423 '), ['thueringen']);
});

test('PLZ_PREFIXES: alle Slugs sind bekannte Bundesländer (Geofabrik)', () => {
  for (const [prefix, slugs] of Object.entries(PLZ_PREFIXES)) {
    assert.match(prefix, /^\d{2}$/, 'Vorsilbe ist 2 Ziffern: ' + prefix);
    assert.ok(slugs.length >= 1, 'Vorsilbe ' + prefix + ' hat mindestens ein Bundesland');
    for (const slug of slugs) {
      assert.ok(KNOWN_SLUGS.has(slug),
        'Slug "' + slug + '" (Vorsilbe ' + prefix + ') muss ein BUNDESLAENDER-Slug sein');
    }
  }
});

test('PLZ_PREFIXES: alle 16 Bundesländer sind abgedeckt', () => {
  const covered = new Set();
  for (const slugs of Object.values(PLZ_PREFIXES)) slugs.forEach((s) => covered.add(s));
  for (const bl of BUNDESLAENDER) {
    assert.ok(covered.has(bl.slug), bl.name + ' (' + bl.slug + ') ist in der PLZ-Tabelle');
  }
});
