from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from receptionist import booking, business
from receptionist.dialog import Receptionist
from receptionist.nlu import RuleNLU

CONFIG = Path(__file__).resolve().parents[1] / "config" / "clinic.json"
TZ = ZoneInfo("Asia/Kolkata")
NOW = datetime(2026, 12, 11, 10, 0, tzinfo=TZ)   # a Friday morning


@pytest.fixture
def biz():
    return business.load(CONFIG)


@pytest.fixture
def cal(biz):
    return booking.Calendar(booking.connect(":memory:"), biz)


@pytest.fixture
def rec(biz, cal):
    return Receptionist(biz, cal, RuleNLU(biz))
