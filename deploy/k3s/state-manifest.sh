#!/bin/sh
# Identifies a directory tree exactly, without changing it:
#   entries  number of files, directories and links
#   content  digest over the sha256 of every regular file
#   meta     digest over every entry's type, mode, owner, size, modification second and link target
# The cutover runs this same script on the retired deployment source and on the K3s copy; equal lines mean an exact copy.
# With "list" as the second argument it prints the full lists instead, for finding a difference.
set -eu
cd "$1"
export LC_ALL=C
files() { find . -xdev -type f -print0 | sort -z | xargs -0 -r sha256sum; }
entries() {
  find . -xdev \( -type f -printf 'f %m %U %G %s %Ts %p\n' \) \
    -o \( -type d -printf 'd %m %U %G - %Ts %p\n' \) \
    -o \( -type l -printf 'l %m %U %G - %Ts %p -> %l\n' \) \
    -o -printf 'other %y %p\n' | sort
}
if [ "${2:-}" = list ]; then
  entries
  files
  exit 0
fi
printf 'entries=%s content=%s meta=%s\n' "$(find . -xdev | wc -l)" \
  "$(files | sha256sum | cut -c1-64)" "$(entries | sha256sum | cut -c1-64)"
