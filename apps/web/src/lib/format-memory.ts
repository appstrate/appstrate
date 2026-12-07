// SPDX-License-Identifier: Apache-2.0

/** A memory size in MiB, in whole gigabytes when it is a multiple of 1024, else in megabytes, in the interface language. */
export function formatMemoryMb(memoryMb: number, language: string): string {
  const wholeGigabytes = memoryMb > 0 && memoryMb % 1024 === 0;
  return new Intl.NumberFormat(language, {
    style: "unit",
    unit: wholeGigabytes ? "gigabyte" : "megabyte",
  }).format(wholeGigabytes ? memoryMb / 1024 : memoryMb);
}
