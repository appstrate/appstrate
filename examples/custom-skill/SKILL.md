---
name: word-count
description: Counts the words of a text. Use it when the user asks for a word count, or for the length of a text in words.
---

# Word count

A word is a run of characters between spaces or line breaks. Punctuation attached to a word belongs to it: `Hello,` is one word, and so is `well-known`.

## Steps

1. Take the text exactly as the user gave it, without its title or your own comments.
2. Count the words. With a terminal, write the text to a file and run `scripts/word_count.py` with `python3`, the file on standard input. Without one, count line by line and add the results.
3. Answer with the number, then with anything you left out of the count.

## Example

Input: "Hello world, this is a test."

Answer: "The text contains 6 words."
