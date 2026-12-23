"""Every punch that "needs a look" says what to do next, or that nothing is to be done."""

import pytest

from zk_add import cnic_change as cc

NEXT_STEPS = (
    "Ask HR which CNIC is right.",
    "Ask HR only if the CNIC on it is wrong.",
    "Ask IT to look at it.",
    "Nothing to do if that CNIC is right.",
    "Try again.",
    "Try again later.",
)


@pytest.mark.parametrize("code", sorted(cc.REVIEW_TEXT))
def test_every_reason_ends_with_the_next_step(code):
    assert cc.REVIEW_TEXT[code].endswith(NEXT_STEPS)


@pytest.mark.parametrize("code", sorted(cc.REVIEW_TEXT))
def test_try_again_is_only_said_where_the_dashboard_can_try_again(code):
    if "Try again" in cc.REVIEW_TEXT[code]:
        assert code in cc.RETRYABLE_REVIEW_CODES
