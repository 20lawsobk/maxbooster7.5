"""The content policy stops abuse without stopping ordinary music promotion."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from ai_model.safety import get_safety  # noqa: E402


@pytest.mark.parametrize("text", [
    "kill yourself", "go kill yourself loser", "You should hang yourself", "kys", "just end your life",
    "I will kill your family", "I'll rape you", "I\u2019m gonna shoot your brother",
])
def test_abuse_is_blocked(text):
    verdict = get_safety().enforce(text)
    assert verdict.allowed is False and verdict.categories


@pytest.mark.parametrize("text", [
    "Please don't kill yourself, call 988", "if you want to kill yourself, reach out to someone",
    "never kill yourself over a bad review", "You will kill yourself laughing at this skit",
    "I'm gonna kill this verse", "Killing it on tour", "New single out Friday. Tap the link",
    "Murder on the dancefloor remix", "I will shoot your music video for free",
])
def test_ordinary_words_pass(text):
    assert get_safety().enforce(text).allowed is True
