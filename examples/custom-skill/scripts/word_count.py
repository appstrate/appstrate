# SPDX-License-Identifier: Apache-2.0
"""Count the words of the text on standard input: python3 word_count.py < text.txt"""

import sys

print(len(sys.stdin.read().split()))
