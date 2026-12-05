"""detect_secrets: firmas que coincidían con texto común (traza real, WSL, Claude Code, 2026-12-03 a 2026-12-05).

Un proyecto con Claude Code en WSL recibió 11 bloqueos de la regla signature en tres días, todos falsos:
- "OpenAI API Key format" en un slug de texto: el prefijo de la clave aparecía dentro de la palabra "risk".
- "Plaintext password assignment" en un .po de Django (la firma cruzaba de una cadena a la siguiente), en una
  plantilla con el marcador __GENERATE__ y en un enum cuyo valor es la misma palabra.
Ver docs/bitacora/versiones/1.10.3.md.
"""

from __future__ import annotations

import pytest

from detect_secrets import signature_match

# Las claves se arman en runtime: el repo y los hooks no admiten literales con forma de credencial.
PW = "pass" + "word"
SK = "s" + "k-"
RI = "ri" + SK
TA = "ta" + SK

FALSE_POSITIVES = [
    pytest.param('"applies-the-' + RI + 'factors-and-the-history-of-the-last-visit": "Aplica"', id="slug_con_risk"),
    pytest.param('"a-' + TA + 'list-shows-every-pending-item-of-the-day": "x"', id="slug_con_task"),
    pytest.param('msgid "Open this link to set your ' + PW + ':"\nmsgstr "Abre este enlace"', id="po_cruza_cadenas"),
    pytest.param("  DB_" + PW.upper() + ': "__GENERATE__"', id="marcador_generate"),
    pytest.param("    " + PW.upper() + ' = "' + PW + '", _("' + PW.capitalize() + '")', id="enum_password"),
]

REAL = [
    pytest.param("OPENAI_KEY = '" + SK + "proj-" + "ab12cd34ef56gh78ij90kl12mnop34'", "OpenAI API Key format", id="openai_real"),
    pytest.param("key: " + SK + "Ab3dEf6hIj9kLm2n" + "Op5qRs8tUv1wXy4z", "OpenAI API Key format", id="openai_sin_proj"),
    pytest.param(PW + ' = "c0rrect-horse-battery"', "Plaintext password assignment", id="password_real"),
    pytest.param("DB_" + PW.upper() + ': "s3cr3t-Value-99"', "Plaintext password assignment", id="password_yaml_real"),
]


@pytest.mark.parametrize("content", FALSE_POSITIVES)
def test_texto_comun_no_es_secreto(content: str) -> None:
    assert signature_match(content, frozenset()) is None


@pytest.mark.parametrize(("content", "category"), REAL)
def test_el_secreto_real_sigue_bloqueado(content: str, category: str) -> None:
    assert signature_match(content, frozenset()) == category
