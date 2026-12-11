"""The same person written differently is not another person; another spelling is.

11 Dec 2026: about 26,500 held punches carry the name the terminal showed at
punch time and no CNIC; the terminal user got a CNIC later. Today's CNIC may be
sent without a person looking only when the saved name is today's name: the
same, with CNIC digits typed after it, or written shorter. Every name and CNIC
here is invented; the shapes are the ones seen on the terminals.
"""

from datetime import timedelta

import pytest
from sqlalchemy import select

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_release_safety import add_interval, clone_event, held_event
from test_attendance_repair import CORRECT_CNIC, WRONG_CNIC, repair_store as repair_store  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add.attendance_release_safety import (
    NAME_CNIC_MIN_DIGITS,
    NAME_DIFFERENT,
    NAME_MIN_LETTERS,
    NAME_SAME,
    NAME_SHORTER,
    name_check,
    names_differ,
)
from zk_add.models import AttendanceEvent, AttendanceRecoveryItem as Item, DeviceUser

# Today's CNIC of the user in the pure tables, and somebody else's.
CNIC = "3520298765431"
OTHER_CNIC = "4220112345679"

# R1: the same name. (saved with the punch, today's name)
SAME_NAMES = [
    ("Rashid Mehmood", "Rashid Mehmood"),
    ("Rashid Mehmood", "rashid mehmood"),
    ("Rashid Mehmood", "RASHID   MEHMOOD"),
    ("Rashid Mehmood", "rashidmehmood"),  # the terminal dropped the space
    ("RashidMehmood", "Rashid Mehmood"),
    ("Rashid-Mehmood", "Rashid Mehmood"),
    ("Rashid.Mehmood.", "Rashid Mehmood"),
    ("M. Aslam", "M Aslam"),
    ("M.Aslam", "M Aslam"),
    ("Dr. Sana (HR)", "Dr Sana HR"),
    ("Imran", "IMRAN"),  # one word
    ("Gul", "gul"),  # shorter than four letters, but the same
    ("Ali Khan 2", "ali khan 2"),  # a number that is part of the name, on both sides
    ("José Pérez", "JOSÉ PÉREZ"),
    ("José Perez", "José Perez"),  # the accent typed as a separate mark
    ("عمران خان", "عمران خان"),
    ("عمران خان", "عمرانخان"),
]

# R3: one name is the other written shorter. (the longer name, the shorter writing)
SHORTER_NAMES = [
    ("Sohail Afzal", "Sohail Af"),  # cut off by the name field
    ("Adnan Qureshi", "Adnan"),  # a word dropped at the end
    ("Muhammad Imran Khan", "Imran"),  # words dropped on both sides
    ("Muhammad Irfan", "MIrfan"),  # an initial for a word
    ("Mumtaz Ahmed", "MumtaAhmed"),  # a word cut short in the middle of the name
    ("Sheikh Muhammad Usman", "S.,.Usman"),
    ("Muhammad Arsalan Aziz", "MArsalanAziz"),
    ("Muhammad Imran Khan", "Imran Khan"),
    ("Imran Khan", "Imra"),  # exactly four letters
    ("Abdul Rehman Siddiqui", "A R Siddiqui"),
    ("Abdul Rehman Siddiqui", "AbdulRSidd"),
    ("Imran Ali", "Imran"),  # the shorter name is wholly inside the longer one
    ("عمران خان", "عمران"),
    # Accepted by the rule as agreed, though they may be two names: a name
    # that only starts another cannot be told from one the terminal cut off.
    # ("Abdullah" and "Shahzad" are not the common words "Abdul" and "Shah".)
    ("Zahida", "Zahid"),
    ("Abdullah", "Abdul"),
    ("Shahzad Ali", "Shah"),
    # Common name words are in the name, but four other letters still match.
    ("Muhammad Aslam", "Muhammad Asla"),
    ("MuhammadAslam", "MuhammadAsla"),
    ("Sohail Afzal", "Sohail A"),  # as ADD cuts a shift worker's name on a 24-byte terminal
    ("Hafiz Muhammad Tariq", "Tariq"),
    ("Muhammad Aslam Khan", "M Aslam Kh"),
    ("Rana Javed", "Rana Jave"),
    ("Shahzad Ali", "Shahz"),  # "Shahzad" is not the common word "Shah"
    ("Abdullah Khan", "Abdullah"),
    ("Ahmed Hassan Khan", "Ahmed Hass"),
    # Typed run together: pieces end at a capital, a whole word or an initial.
    ("Muhammad Imtiaz Akbar", "imtiazakbar"),
    ("Muhammad Irfan", "mirfan"),
    ("Muhammad Sajid Shareef", "sajidshareef"),
    ("Muhammad Sajid Shareef", "SajidShareef"),
]

# Not the same person as far as ADD can tell: a person decides.
DIFFERENT_NAMES = [
    # Typed run together, the other person's name: a piece may not end part-way
    # through a written word ("shei" + "khali" is not "Sheikh" + "Ali").
    ("Sheikh Khalid", "SheikhAli"),
    ("Sheikh Khalid", "sheikhali"),
    ("Abdul Latif", "AbdulAtif"),
    ("Abdul Latif", "abdulatif"),
    ("Haji Ishaq", "HajiSha"),
    ("Haji Ishaq", "hajisha"),
    ("Mumtaz Ahmed", "mumtaahmed"),  # no capital shows where "Mumta" ends
    ("Faisal Hayat", "Kamran Azam"),  # a reused user ID
    ("FaisalHayat", "KamranAzam"),
    ("Muhammad Ahmed", "Afzal"),
    ("Muhammad Ali", "M.Ali"),  # no piece of four letters
    ("Muhammad Ali", "M Ali"),
    ("Muhammad Ali Khan", "M A K"),  # initials only
    ("Muhammad Ali Khan", "MAK"),
    ("Amoos Gill", "Amous"),  # another spelling
    ("Kamal", "Akmal"),
    ("Ijaz Khan", "Ejaz"),
    ("Shoukat Ali", "Shaukat"),
    ("Imran Khan", "Imran Ali"),  # two people who share a first name
    ("Imran Khan", "Imran Khattak"),
    ("Muhammad Aslam", "Muhammad Akram"),
    ("Ali Khan", "Ali"),  # the shorter writing has fewer than four letters
    ("Gul Zaman", "Gul"),
    ("Ali Raza", "Raza Ali"),  # the words in another order
    ("Imran Khan", "Khan Imran"),
    ("Imran", "Imraan"),  # one-word names, another spelling
    ("Sana", "Hina"),
    ("Abdul Rehman", "Abdur Rehman"),
    ("Abdul Rehman", "AbdulRahman"),
    ("Muhammad Imran Khan", "Imrankhan Muhammad"),
    ("José Pérez", "Jose Perez"),  # an accent is a spelling
    ("عمران خان", "Imran Khan"),  # another script
    ("Ali Khan 2", "Ali Khan"),  # a number tells two people apart
    ("Ali Khan 2", "Ali Khan 3"),
    ("Ali 12 Khan", "Ali Khan"),  # digits in the middle of a name
    ("Ali2Khan", "AliKhan"),
    ("Imran Khan 12345", "Imran Khan"),  # too few digits for a CNIC
    ("Imran Khan 12345", "Imran"),
    # Only common name words match (see COMMON_WORD_NAMES below).
    ("Muhammad Usman", "Muhammad"),
    ("Muhammad Imran Khan", "Muhammad Khan"),
    ("Muhammad Imran Khan", "M.I.Khan"),
    # Two people who share a first word. Run together, the shorter name could be
    # cut into pieces of the longer one only by a piece across its space:
    # "shei" + "khali(d)", "abdu" + "latif", "saleem" + "ali" from "Malik".
    ("Sheikh Khalid", "Sheikh Ali"),
    ("Abdul Latif", "Abdul Atif"),
    ("Saleem Malik", "Saleem Ali"),
    # The same with ADD's own cut of today's name (see the test below).
    ("Haji Ishaq", "Haji Sha"),  # "Haji Shahid", a shift worker
    ("Sheikh Hamid", "Sheikh Ami"),  # "Sheikh Amir"
]

# 11 Dec 2026 review. On a 24-byte terminal ADD cuts today's name to 10 bytes
# when it writes the CNIC (8 for a shift worker), so the roster says
# "Muhammad A" or just "Muhammad". Such a name is "written shorter" than every
# Muhammad's name: the letters of a common name word must not count.
# (the name saved with the punch, today's name on the roster)
COMMON_WORD_NAMES = [
    ("Muhammad Asif", "Muhammad A"),  # today's user is Muhammad Aslam, cut by ADD
    ("Muhammad Aslam", "Muhammad A"),  # may be the same person: the cut name cannot say, a person decides
    ("Muhammad Tariq", "Muhammad"),  # a shift worker's name, cut to 8 bytes
    ("Hafiz Muhammad Tariq", "Hafiz Muha"),
    ("Chaudhry Mushtaq", "Chaudhry M"),
    ("Syed Asad Ali", "Syed Asa"),
    ("Imran Khan", "Khan"),  # the only piece of four letters is a common surname
    ("Mehmood Khan", "M Khan"),
    ("Sohail Ahmed", "S Ahmed"),
    ("Rana Javed", "Rana Jav"),  # three other letters are not four
    ("Ali Raza", "Ali R"),
    # Run together on the terminal: still only the common word.
    ("MuhammadAsif", "Muhammad A"),
    ("MuhammadAsif", "MuhammadAs"),
    ("Muhammad Asif", "MuhammadA"),
    ("Mohammad Asif", "Mohammad A"),  # another spelling of the same word
    ("Khan Khanzada", "Khan"),  # cut off after a common word: nothing that counts is left
]


def ident(value) -> str:
    return "none" if value is None else "".join(
        character if character.isascii() and character.isalnum() else "_" for character in str(value)
    ) or "empty"


def pair_id(pair) -> str:
    return "__".join(ident(value) for value in pair)


@pytest.mark.parametrize("saved, current", SAME_NAMES, ids=map(pair_id, SAME_NAMES))
def test_the_same_name_is_the_same_person(saved, current):
    for cnic in (CNIC, None):
        assert name_check(saved, current, current_cnic=cnic) == NAME_SAME
        assert name_check(current, saved, current_cnic=cnic) == NAME_SAME
        assert names_differ(saved, current, current_cnic=cnic) is False
    assert names_differ(saved, current) is False


@pytest.mark.parametrize("longer, shorter", SHORTER_NAMES, ids=map(pair_id, SHORTER_NAMES))
def test_a_name_written_shorter_is_the_same_person_either_way_round(longer, shorter):
    for cnic in (CNIC, None):
        # The punch may carry the long name and today's user the short one, or the reverse.
        assert name_check(longer, shorter, current_cnic=cnic) == NAME_SHORTER
        assert name_check(shorter, longer, current_cnic=cnic) == NAME_SHORTER
        assert names_differ(longer, shorter, current_cnic=cnic) is False
        assert names_differ(shorter, longer, current_cnic=cnic) is False


@pytest.mark.parametrize("saved, current", DIFFERENT_NAMES, ids=map(pair_id, DIFFERENT_NAMES))
def test_another_name_or_spelling_is_left_to_a_person(saved, current):
    for cnic in (CNIC, None):
        assert name_check(saved, current, current_cnic=cnic) == NAME_DIFFERENT
        assert name_check(current, saved, current_cnic=cnic) == NAME_DIFFERENT
        assert names_differ(saved, current, current_cnic=cnic) is True
        assert names_differ(current, saved, current_cnic=cnic) is True


@pytest.mark.parametrize("saved, current", COMMON_WORD_NAMES, ids=map(pair_id, COMMON_WORD_NAMES))
def test_a_match_on_common_name_words_alone_is_left_to_a_person(saved, current):
    for cnic in (CNIC, None):
        assert name_check(saved, current, current_cnic=cnic) == NAME_DIFFERENT
        assert name_check(current, saved, current_cnic=cnic) == NAME_DIFFERENT
        assert names_differ(saved, current, current_cnic=cnic) is True


def test_adds_own_cut_of_a_name_is_what_the_common_words_guard_against():
    """The roster names in the table above are what ADD itself writes to a 24-byte terminal."""
    from zk_add.identity import build_machine_name, parse_machine_name

    def roster_name(full, **options):
        return parse_machine_name(build_machine_name(display_name=full, cnic=CNIC, byte_limit=24, **options)).display_name

    assert roster_name("Muhammad Aslam") == "Muhammad A"
    assert roster_name("Muhammad Aslam", shift_worker=True) == "Muhammad"
    assert roster_name("Sohail Afzal", shift_worker=True) == "Sohail A"
    # Every other Muhammad is "written longer" than these: none may pass as the same person.
    others = ["Muhammad Asif", "Muhammad Akram", "Muhammad Tariq", "Muhammad Usman", "Muhammad Ali"]
    for today in (roster_name("Muhammad Aslam"), roster_name("Muhammad Aslam", shift_worker=True)):
        assert [name_check(saved, today, current_cnic=CNIC) for saved in others] == [NAME_DIFFERENT] * 5
    # A name with nothing common in its first letters is still recognised when cut.
    assert name_check("Sohail Afzal", roster_name("Sohail Afzal", shift_worker=True)) == NAME_SHORTER
    assert name_check("Adnan Qureshi", roster_name("Adnan Qureshi")) == NAME_SHORTER
    # A cut that ends inside the second word is no piece of another person's name either.
    assert roster_name("Haji Shahid", shift_worker=True) == "Haji Sha"
    assert roster_name("Sheikh Amir") == "Sheikh Ami"
    assert name_check("Haji Ishaq", "Haji Sha", current_cnic=CNIC) == NAME_DIFFERENT
    assert name_check("Sheikh Hamid", "Sheikh Ami", current_cnic=CNIC) == NAME_DIFFERENT


def test_a_piece_never_runs_across_a_space_of_the_shorter_name():
    """11 Dec 2026 safety check. Run together, "Sheikh Ali" is "shei" + "khali", the start of
    "Khalid": a piece that took the end of one written word and the start of the next. Every
    space or mark between two words of the shorter name ends a piece; inside one written word
    pieces may still be cut ("MIrfan", "MumtaAhmed")."""
    assert name_check("Sheikh Khalid", "Sheikh Ali") == NAME_DIFFERENT
    assert name_check("Sheikh Khalid", "Sheikh.Ali") == NAME_DIFFERENT  # punctuation is a space too
    assert name_check("Abdul Latif", "Abdul-Atif") == NAME_DIFFERENT
    assert name_check("Sheikh Khalid", "Sheikh Khali") == NAME_SHORTER  # a cut-off is unchanged
    assert name_check("Muhammad Irfan", "MIrfan") == NAME_SHORTER
    assert name_check("Mumtaz Ahmed", "MumtaAhmed") == NAME_SHORTER
    assert name_check("Abdul Rehman Siddiqui", "A R Siddiqui") == NAME_SHORTER
    assert name_check("Abdul Rehman Siddiqui", "Abd Reh Sidd") == NAME_SHORTER  # each word its own piece
    # The longer name's words may still be skipped between the shorter name's words.
    assert name_check("Muhammad Imran Khan", "M Khan") == NAME_DIFFERENT  # only common letters
    assert name_check("Muhammad Imran Tariq", "M Tariq") == NAME_SHORTER


def test_the_common_name_words_are_lower_case_words_of_letters():
    from zk_add.attendance_release_safety import NAME_COMMON_WORDS, _name_words

    # The list the owner agreed on 11 Dec 2026 (its effect was measured on production with
    # exactly these words): a change here changes which punches ADD releases by itself.
    assert NAME_COMMON_WORDS == {
        "muhammad", "mohammad", "muhammed", "mohammed", "mohd", "md", "m", "abdul", "syed", "hafiz",
        "malik", "sheikh", "shaikh", "ghulam", "chaudhry", "chaudhary", "choudhry", "chaudary", "rana",
        "raja", "mian", "haji", "khan", "shah", "ali", "ahmed", "ahmad", "hussain",
    }
    # Each must be exactly what a name is split into, or it would never match.
    assert all(_name_words(word) == [word] and word.isalpha() for word in NAME_COMMON_WORDS)
    # Ordinary given names are not in it: they are what tells people apart.
    assert not {"imran", "sohail", "adnan", "usman", "tariq", "aslam", "javed"} & NAME_COMMON_WORDS


# R2: CNIC digits typed after the name. (saved, today's name, today's CNIC, the answer)
DIGIT_NAMES = [
    # The owner's case: the name field cut the CNIC at twelve digits.
    ("Rana Javed-352029876543", "Rana Javed", CNIC, NAME_SAME),
    ("Rana Javed-352029876543", "Rana Javed", None, NAME_SAME),
    ("Rana Javed-352029876543", "Rana Javed", OTHER_CNIC, NAME_DIFFERENT),
    # No separator, and digits on today's name too.
    ("asif3520298765431", "asif352029", CNIC, NAME_SAME),
    ("asif3520298765431", "asif352029", None, NAME_SAME),
    ("asif3520298765431", "asif352029", OTHER_CNIC, NAME_DIFFERENT),
    ("asif3520298765431", "asif352028", CNIC, NAME_DIFFERENT),  # today's digits are not this CNIC
    # Dashes, dots and spaces as people type a CNIC.
    ("Asif 35202-9876543-1", "Asif", CNIC, NAME_SAME),
    ("Asif 35202 9876543 1", "Asif", CNIC, NAME_SAME),
    ("Asif.35202.9876543.1", "Asif", CNIC, NAME_SAME),
    ("Asif_3520298765431", "Asif", CNIC, NAME_SAME),
    ("Asif 35202-9876543-1", "Asif", OTHER_CNIC, NAME_DIFFERENT),
    ("Asif 35202-9876543-1", "Asif", None, NAME_SAME),
    # ADD's shift-worker marker before the digits.
    ("Asif-S-352029876543", "Asif", CNIC, NAME_SAME),
    ("Asif -S 352029876543", "Asif", CNIC, NAME_SAME),
    ("Asif-S-352029876543", "Asif", OTHER_CNIC, NAME_DIFFERENT),
    # The whole CNIC, and more digits than a CNIC has.
    ("Rana Javed-3520298765431", "Rana Javed", CNIC, NAME_SAME),
    ("Rana Javed 3520298765431", "Rana Javed", CNIC, NAME_SAME),
    ("Rana Javed-35202987654319", "Rana Javed", CNIC, NAME_SAME),  # only the first 13 count
    ("Rana Javed-3520298765431", "Rana Javed", OTHER_CNIC, NAME_DIFFERENT),
    ("Rana Javed-3520298765439", "Rana Javed", CNIC, NAME_DIFFERENT),  # the last digit mistyped
    ("Rana Javed-352029876549", "Rana Javed", CNIC, NAME_DIFFERENT),  # a digit left out
    # Just enough digits, and one too few.
    ("Rana Javed-352029", "Rana Javed", CNIC, NAME_SAME),
    ("Rana Javed-352028", "Rana Javed", CNIC, NAME_DIFFERENT),
    ("Rana Javed-35202", "Rana Javed", CNIC, NAME_DIFFERENT),  # five digits stay part of the name
    ("Rana Javed-35202", "Rana Javed", None, NAME_DIFFERENT),
    # A run of digits that starts somewhere inside the CNIC is not its start.
    ("Rana Javed-529876543", "Rana Javed", CNIC, NAME_DIFFERENT),
    ("Rana Javed-298765431", "Rana Javed", CNIC, NAME_DIFFERENT),
    # A letter typed before the digits, as ADD already reports.
    ("A.Saleem-A3520298765431", "A.Saleem", CNIC, NAME_SAME),
    ("A.Saleem-A3520298765431", "A.Saleem", OTHER_CNIC, NAME_DIFFERENT),
    ("A.Saleem-A352029876543", "A.Saleem", CNIC, NAME_SHORTER),
    # Digits removed, then the name written shorter or with no space.
    ("Sohail Af-352029876543", "Sohail Afzal", CNIC, NAME_SHORTER),
    ("SohailAfzal352029876543", "Sohail Afzal", CNIC, NAME_SAME),
    ("MIrfan-3520298765", "Muhammad Irfan", CNIC, NAME_SHORTER),
    ("MIrfan-3520298765", "Muhammad Irfan", OTHER_CNIC, NAME_DIFFERENT),
    # The right digits never make another name the same.
    ("Kamran Azam-352029876543", "Faisal Hayat", CNIC, NAME_DIFFERENT),
    ("Kamran Azam-352029876543", "Faisal Hayat", None, NAME_DIFFERENT),
    ("Amous-352029876543", "Amoos Gill", CNIC, NAME_DIFFERENT),
    # A name made only of digits leaves no name to compare.
    ("3520298765431", "Rana Javed", CNIC, NAME_DIFFERENT),
    ("3520298765431", "Rana Javed", None, NAME_DIFFERENT),
    ("352029876543", "Rana Javed", CNIC, NAME_DIFFERENT),
    ("35202-9876543-1", "3520298765", CNIC, NAME_DIFFERENT),
    ("35202-9876543-1", "3520298765", None, NAME_DIFFERENT),
    ("4220112345679", "Rana Javed", CNIC, NAME_DIFFERENT),
    # The same as written is the same, whatever the digits are.
    ("Gate 100200", "gate 100200", CNIC, NAME_SAME),
    ("3520298765431", "3520298765431", OTHER_CNIC, NAME_SAME),
    # Digits in the middle are not at the end: nothing is removed.
    ("Rana 352029876543 Javed", "Rana Javed", CNIC, NAME_DIFFERENT),
    ("352029876543 Rana Javed", "Rana Javed", CNIC, NAME_DIFFERENT),
    # Digits typed in another script are the same digits.
    ("Rana Javed-٣٥٢٠٢٩٨٧٦٥٤٣", "Rana Javed", CNIC, NAME_SAME),
    ("Rana Javed-٣٥٢٠٢٩٨٧٦٥٤٣", "Rana Javed", OTHER_CNIC, NAME_DIFFERENT),
    ("Rana Javed-٣٥٢٠٢٩٨٧٦٥٤٣١", "Rana Javed", OTHER_CNIC, NAME_DIFFERENT),
]


def digit_id(row) -> str:
    saved, current, cnic, answer = row
    known = "unknown" if cnic is None else "own" if cnic == CNIC else "other"
    return f"{ident(saved)}__{ident(current)}__{known}__{answer}"


@pytest.mark.parametrize("saved, current, cnic, expected", DIGIT_NAMES, ids=map(digit_id, DIGIT_NAMES))
def test_cnic_digits_after_a_name_must_be_the_start_of_todays_cnic(saved, current, cnic, expected):
    assert name_check(saved, current, current_cnic=cnic) == expected
    assert name_check(current, saved, current_cnic=cnic) == expected
    assert names_differ(saved, current, current_cnic=cnic) is (expected == NAME_DIFFERENT)


def test_todays_cnic_may_be_given_with_its_dashes():
    assert name_check("Rana Javed-352029876543", "Rana Javed", current_cnic="35202-9876543-1") == NAME_SAME
    assert name_check("Rana Javed-352029876543", "Rana Javed", current_cnic="42201-1234567-9") == NAME_DIFFERENT
    # An unreadable CNIC is an unknown one: the digits are ignored, the letters still decide.
    assert name_check("Rana Javed-352029876543", "Rana Javed", current_cnic="") == NAME_SAME
    assert name_check("Kamran Azam-352029876543", "Rana Javed", current_cnic="") == NAME_DIFFERENT


@pytest.mark.parametrize("saved, current", [
    (None, "Rana Javed"), ("", "Rana Javed"), ("   ", "Rana Javed"), ("-.,", "Rana Javed"),
    (None, None), ("", ""), (None, ""), ("-.,", "  "),
], ids=["no_saved", "empty_saved", "blank_saved", "punctuation_saved", "neither", "both_empty",
        "none_and_empty", "punctuation_and_blank"])
def test_a_punch_saved_without_a_name_never_differs(saved, current):
    """Unchanged: a punch saved without a name carries no name evidence either way."""
    for cnic in (CNIC, OTHER_CNIC, None):
        assert name_check(saved, current, current_cnic=cnic) is None
        assert names_differ(saved, current, current_cnic=cnic) is False


@pytest.mark.parametrize("current", [None, "", "   ", "-.,", "."],
                         ids=["none", "empty", "blank", "punctuation", "dot"])
def test_a_saved_name_cannot_be_the_name_of_a_user_who_has_none(current):
    """A name was saved with the punch and today's user has no name: nothing to compare is not "the same"."""
    for cnic in (CNIC, OTHER_CNIC, None):
        assert name_check("Kamran Azam", current, current_cnic=cnic) == NAME_DIFFERENT
        assert names_differ("Kamran Azam", current, current_cnic=cnic) is True


def test_the_limits_are_the_ones_the_owner_agreed():
    assert NAME_MIN_LETTERS == 4 and NAME_CNIC_MIN_DIGITS == 6
    # Three letters are never "written shorter", four are.
    assert name_check("Imran Khan", "Imr") == NAME_DIFFERENT
    assert name_check("Imran Khan", "Imra") == NAME_SHORTER
    # Pieces must follow the order of the words and each start a different word.
    assert name_check("Muhammad Imran Khan", "KhanImran") == NAME_DIFFERENT
    assert name_check("Imran Khan", "ImranImran") == NAME_DIFFERENT
    assert name_check("Imran Qureshi", "ImQureshi") == NAME_SHORTER
    assert name_check("Imran Qureshi", "ImQur") == NAME_DIFFERENT  # no piece of four letters
    assert name_check("Imran Khan", "ImKhan") == NAME_DIFFERENT  # its only long piece is a common word
    # Letters of common words do not count towards the four; other letters do.
    assert name_check("Muhammad Aslam", "Muhammad Asl") == NAME_DIFFERENT
    assert name_check("Muhammad Aslam", "Muhammad Asla") == NAME_SHORTER


def test_a_very_long_name_is_compared_without_trouble():
    from time import monotonic

    long_name = " ".join(["Mehrban"] * 30)
    assert name_check(long_name, "Mehrban" * 30) == NAME_SAME
    assert name_check(long_name, "M" * 29 + "Mehrban") == NAME_SHORTER
    assert name_check(long_name, "M" * 31) == NAME_DIFFERENT
    common = " ".join(["Muhammad"] * 30)
    assert name_check(common, "Muhammad" * 30) == NAME_SAME
    assert name_check(common, "M" * 29 + "Muhammad") == NAME_DIFFERENT  # nothing but a common word
    assert name_check("a" * 255, "a" * 254 + "b") == NAME_DIFFERENT
    # Names no terminal holds: a plain cut-off is still seen, nothing else is searched for.
    began = monotonic()
    many_words = " ".join(["ab"] * 85)  # as long as the saved name can be
    assert name_check(many_words, "ab" * 84) == NAME_SHORTER
    assert name_check(many_words, "ab" * 83 + "ax") == NAME_DIFFERENT
    assert name_check(many_words, "a" * 84 + "abab") == NAME_DIFFERENT
    assert name_check("1 " * 126 + "x", "y") == NAME_DIFFERENT
    assert name_check("1-" * 127, "Rana Javed", current_cnic=CNIC) == NAME_DIFFERENT
    assert monotonic() - began < 5  # generous: each comparison takes a few milliseconds


# The rule as the send checks apply it ---------------------------------------------


def preview_row(db, event_id):
    return direct.preview(db, [event_id])["rows"][0]


def test_named_punches_of_the_same_person_are_released_by_one_click(store):
    """The owner's case: the saved name is today's name plus the cut-off CNIC."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = f"Correct Name-{CORRECT_CNIC[:12]}"
        shorter = clone_event(
            db, event, display_name="Correct Na", device_event_time=event.device_event_time + timedelta(hours=1),
        )
        compact = clone_event(
            db, event, display_name="correctname", device_event_time=event.device_event_time + timedelta(hours=2),
        )
        db.commit()
        ids = [event_id, shorter.id, compact.id]
    with sessions() as db:
        rows = {row["event_id"]: row for row in direct.preview(db, ids)["rows"]}
        assert [rows[key]["name_check"] for key in ids] == ["SAME", "SHORTER", "SAME"]
        for row in rows.values():
            assert row["punch_time_cnic"] == "NONE" and "NAME_DIFFERS" not in row["evidence_signals"]
            assert row["decision_kind"] == "CONFIRM_TODAY"
        # No name here is another person's. A person ticking by hand gets one
        # tick for the punches saved under today's name and one, showing the
        # saved name, for the punch whose name is only written shorter.
        assert rows[event_id]["decision_group"] == rows[compact.id]["decision_group"]
        assert rows[shorter.id]["decision_group"] not in {rows[event_id]["decision_group"], f"row|{shorter.id}"}
        assert rows[shorter.id]["decision_group"].startswith("today|")
        assert [rows[key]["punch_display_name"] for key in ids] == [None, "Correct Na", None]
        job, not_matching = direct.quick_release(
            db, actor="operator", event_ids=ids, idempotency_key="same-person-quick-1",  # gitleaks:allow -- test idempotency key, not a secret
        )
        db.commit()
        assert not_matching == 0 and job.eligible_count == 3
        items = db.scalars(select(Item).order_by(Item.attendance_event_id)).all()
        assert [(item.status, item.result["cnic_choice"]) for item in items] == [("READY", "CURRENT")] * 3
        direct.advance_once(db)
        db.commit()
        # Oracle gets today's CNIC with today's name, not the name typed on the terminal then.
        from zk_add.crypto import decrypt_json
        from zk_add.models import AttendanceForceReleaseDecision as Decision

        payloads = [decrypt_json(row.payload_encrypted) for row in db.scalars(select(Decision)).all()]
        assert {payload["cnic"] for payload in payloads} == {CORRECT_CNIC}
        assert {payload["employee_name"] for payload in payloads} == {"Correct Name"}
        # The audit trail says on what kind of name match each punch went, and nothing else about the name.
        from zk_add.models import AuditEvent

        queued = db.scalars(select(AuditEvent).where(
            AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_QUEUED").order_by(AuditEvent.id)).all()
        assert [row.after["name_check"] for row in queued] == ["SAME", "SHORTER", "SAME"]
        assert all("Correct" not in str(row.after) and CORRECT_CNIC[:12] not in str(row.after) for row in queued)


def test_digits_of_another_cnic_in_the_saved_name_stop_the_one_click_release(store):
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = f"Correct Name-{WRONG_CNIC[:12]}"
        other_person = clone_event(
            db, event, display_name="Kamran Azam", device_event_time=event.device_event_time + timedelta(hours=1),
        )
        spelling = clone_event(
            db, event, display_name="Corect Name", device_event_time=event.device_event_time + timedelta(hours=2),
        )
        db.commit()
        ids = [event_id, other_person.id, spelling.id]
    with sessions() as db:
        rows = {row["event_id"]: row for row in direct.preview(db, ids)["rows"]}
        for key in ids:
            assert rows[key]["name_check"] == "DIFFERENT" and "NAME_DIFFERS" in rows[key]["evidence_signals"]
            # A person may still decide each punch on its own.
            assert rows[key]["exclusion"] is None and rows[key]["decision_group"] == f"row|{key}"
            assert rows[key]["punch_display_name"]
        job, _not_matching = direct.quick_release(
            db, actor="operator", event_ids=ids, idempotency_key="other-person-quick-1",  # gitleaks:allow -- test idempotency key, not a secret
        )
        db.commit()
        assert job.eligible_count == 0
        items = db.scalars(select(Item)).all()
        assert {(item.status, item.error_code) for item in items} == {("SKIPPED", "CNIC_CHOICE_REQUIRED")}
        assert {db.get(AttendanceEvent, key).ords_status for key in ids} == {"BLOCKED_IDENTITY"}


def test_adds_own_cut_of_a_common_name_does_not_release_another_persons_punches(store):
    """11 Dec 2026 review. The user ID changed hands on the terminal while the earlier holder had
    no CNIC, so the name is the only evidence. Today's holder is "Muhammad Aslam"; ADD wrote the
    CNIC into the 24-byte name field and the roster now says "Muhammad A" (a shift worker:
    "Muhammad"). The earlier holder's punches were released under today's CNIC."""
    from zk_add.identity import build_machine_name, parse_machine_name

    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = "Muhammad Asif"  # who held the user ID when the punch was made
        user = db.scalar(select(DeviceUser))
        machine_name = build_machine_name(display_name="Muhammad Aslam", cnic=CORRECT_CNIC, byte_limit=24)
        user.display_name = parse_machine_name(machine_name).display_name
        assert user.display_name == "Muhammad A"
        own = clone_event(  # today's holder's own earlier punch: the cut name cannot tell it apart
            db, event, display_name="Muhammad Aslam", device_event_time=event.device_event_time + timedelta(hours=1),
        )
        db.commit()
        ids = [event_id, own.id]
    with sessions() as db:
        rows = {row["event_id"]: row for row in direct.preview(db, ids)["rows"]}
        for key, saved in ((event_id, "Muhammad Asif"), (own.id, "Muhammad Aslam")):
            assert rows[key]["name_check"] == "DIFFERENT" and "NAME_DIFFERS" in rows[key]["evidence_signals"]
            # A person can still send each one, seeing the name saved with it.
            assert rows[key]["exclusion"] is None and rows[key]["cnic_choices"] == ["CURRENT"]
            assert rows[key]["decision_group"] == f"row|{key}" and rows[key]["punch_display_name"] == saved
        job, _not_matching = direct.quick_release(
            db, actor="operator", event_ids=ids, idempotency_key="cut-common-name-1",  # gitleaks:allow -- test idempotency key, not a secret
        )
        db.commit()
        assert job.eligible_count == 0
        assert {(item.status, item.error_code) for item in db.scalars(select(Item)).all()} == {
            ("SKIPPED", "CNIC_CHOICE_REQUIRED")}
        assert {db.get(AttendanceEvent, key).ords_status for key in ids} == {"BLOCKED_IDENTITY"}
        # The same for a shift worker, whose name ADD cuts to "Muhammad".
        user = db.scalar(select(DeviceUser))
        user.display_name = parse_machine_name(build_machine_name(
            display_name="Muhammad Aslam", cnic=CORRECT_CNIC, shift_worker=True, byte_limit=24)).display_name
        assert user.display_name == "Muhammad"
        db.commit()
    with sessions() as db:
        rows = direct.preview(db, ids)["rows"]
        assert [row["name_check"] for row in rows] == ["DIFFERENT", "DIFFERENT"]
        assert direct.quick_decisions(rows) == ([], [])


def test_another_name_with_the_same_first_word_is_not_released_by_one_click(store):
    """11 Dec 2026 safety check. The user ID changed hands; today's holder is "Abdul Atif". The
    earlier holder's "Abdul Latif" was taken as "Abdul Atif" written shorter ("abdu" + "latif")
    and his punches were queued for Oracle under today's CNIC."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = "Abdul Latif"  # who held the user ID when the punch was made
        db.scalar(select(DeviceUser)).display_name = "Abdul Atif"
        own = clone_event(  # today's holder's own earlier punch, under a longer name
            db, event, display_name="Abdul Atif Qureshi", device_event_time=event.device_event_time + timedelta(hours=1),
        )
        db.commit()
        ids = [event_id, own.id]
    with sessions() as db:
        rows = {row["event_id"]: row for row in direct.preview(db, ids)["rows"]}
        assert rows[event_id]["name_check"] == "DIFFERENT" and "NAME_DIFFERS" in rows[event_id]["evidence_signals"]
        assert rows[event_id]["decision_group"] == f"row|{event_id}"
        assert rows[event_id]["punch_display_name"] == "Abdul Latif"
        assert rows[own.id]["name_check"] == "SHORTER"
        job, _not_matching = direct.quick_release(
            db, actor="operator", event_ids=ids, idempotency_key="shared-first-word-1",  # gitleaks:allow -- test idempotency key, not a secret
        )
        db.commit()
        assert job.eligible_count == 1
        items = {item.attendance_event_id: (item.status, item.error_code) for item in db.scalars(select(Item)).all()}
        assert items == {event_id: ("SKIPPED", "CNIC_CHOICE_REQUIRED"), own.id: ("READY", None)}
        direct.advance_once(db)
        db.commit()
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"
        assert db.get(AttendanceEvent, own.id).ords_status == "PENDING"


def test_a_named_punch_is_not_released_to_a_user_who_has_no_name(store):
    """11 Dec 2026 review: nothing to compare the saved name with was taken as "nothing against it",
    and Oracle got the punch's saved name next to today's CNIC."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = "Kamran Azam"
        db.scalar(select(DeviceUser)).display_name = ""  # the terminal name is only "-<CNIC>"
        unnamed = clone_event(db, event, display_name=None, device_event_time=event.device_event_time + timedelta(hours=1))
        db.commit()
        ids = [event_id, unnamed.id]
    with sessions() as db:
        rows = {row["event_id"]: row for row in direct.preview(db, ids)["rows"]}
        named = rows[event_id]
        assert named["name_check"] == "DIFFERENT" and "NAME_DIFFERS" in named["evidence_signals"]
        assert named["decision_group"] == f"row|{event_id}" and named["punch_display_name"] == "Kamran Azam"
        # A punch saved without a name carries no name evidence, as before.
        assert rows[unnamed.id]["name_check"] is None and "NAME_DIFFERS" not in rows[unnamed.id]["evidence_signals"]
        job, _not_matching = direct.quick_release(
            db, actor="operator", event_ids=ids, idempotency_key="nameless-user-1",  # gitleaks:allow -- test idempotency key, not a secret
        )
        db.commit()
        assert job.eligible_count == 1
        items = {item.attendance_event_id: (item.status, item.error_code) for item in db.scalars(select(Item)).all()}
        assert items == {event_id: ("SKIPPED", "CNIC_CHOICE_REQUIRED"), unnamed.id: ("READY", None)}
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"


def test_the_name_rule_reads_todays_cnic_of_the_user(store):
    """The digits are checked against the CNIC the send would carry, not against a guess."""
    from zk_add.crypto import cnic_lookup, encrypt_cnic

    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = f"Correct Name-{CORRECT_CNIC[:12]}"
        db.commit()
    with sessions() as db:
        assert preview_row(db, event_id)["name_check"] == "SAME"
        # HR corrects the user's CNIC: the digits saved with the old punch are no longer its start.
        user = db.scalar(select(DeviceUser))
        user.cnic_encrypted, user.cnic_lookup_hash = encrypt_cnic(WRONG_CNIC), cnic_lookup(WRONG_CNIC)
        db.commit()
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["name_check"] == "DIFFERENT" and "NAME_DIFFERS" in row["evidence_signals"]


def test_a_same_name_never_overrides_what_the_records_show(store):
    """The name is soft evidence only: another CNIC on record still refuses the send."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = "Correct Name"
        add_interval(db, event, cnic=WRONG_CNIC, start=-timedelta(days=5), end=-timedelta(hours=2))
        add_interval(db, event, cnic="3520255555551", start=timedelta(hours=1), end=timedelta(days=4))
        db.commit()
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["name_check"] == "SAME" and row["punch_time_cnic"] == "CONFLICT"
        choices, _send_now = direct.quick_decisions([row])
        assert choices == []
