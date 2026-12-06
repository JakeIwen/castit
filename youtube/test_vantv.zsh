#!/bin/zsh
set -eu -o pipefail
root=${0:A:h}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
export TEST_TMP=$tmp VAN_TV=http://example.test PATH="$tmp/bin:$PATH"
cat > "$tmp/bin/pgrep" <<'EOF'
#!/bin/zsh
[[ $TEST_CASE == nobrave && $2 == 'Brave Browser' ]] && exit 1
exit 0
EOF
cat > "$tmp/bin/osascript" <<'EOF'
#!/bin/zsh
case $2 in
  *'Brave Browser'*)
    if [[ $TEST_CASE == denied ]]; then
      print -u2 'Not authorized to send Apple events to Brave Browser. (-1743)'
      exit 1
    fi
    print 'https://www.youtube.com/' ;;
  *'Google Chrome'*)
    [[ $TEST_CASE == (chrome|nobrave) ]] && print 'https://www.youtube.com/watch?v=abcdefghijk' ;;
esac
exit 0
EOF
cat > "$tmp/bin/pbpaste" <<'EOF'
#!/bin/zsh
print 'https://www.youtube.com/'
EOF
cat > "$tmp/bin/curl" <<'EOF'
#!/bin/zsh
print -r -- "$*" >> "$TEST_TMP/posts"
print '{"done":true}'
EOF
chmod +x "$tmp/bin/"*
export TEST_CASE=chrome
zsh "$root/vantv.zsh" > "$tmp/out" 2> "$tmp/err"
/usr/bin/grep -q 'abcdefghijk' "$tmp/posts"
print 'PASS: Brave homepage falls through to Chrome video'
: > "$tmp/posts"
export TEST_CASE=nobrave
zsh "$root/vantv.zsh" > "$tmp/out" 2> "$tmp/err"
/usr/bin/grep -q 'abcdefghijk' "$tmp/posts"
print 'PASS: Brave not running falls through to Chrome video'
: > "$tmp/posts"
export TEST_CASE=denied
if zsh "$root/vantv.zsh" > "$tmp/out" 2> "$tmp/err"; then exit 1; fi
/usr/bin/grep -q 'Automation permission denied for Brave Browser' "$tmp/err"
[[ ! -s $tmp/posts ]]
print 'PASS: Automation denial stops without posting'
export TEST_CASE=none
if zsh "$root/vantv.zsh" > "$tmp/out" 2> "$tmp/err"; then exit 1; fi
/usr/bin/grep -q 'No YouTube link given' "$tmp/err"
! /usr/bin/grep -q 'read-only' "$tmp/err"
[[ ! -s $tmp/posts ]]
print 'PASS: no candidates reports existing error'
if zsh "$root/vantv.zsh" 'https://www.youtube.com/' > "$tmp/out" 2> "$tmp/err"; then exit 1; fi
/usr/bin/grep -q 'No video id' "$tmp/err"
[[ ! -s $tmp/posts ]]
print 'PASS: explicit invalid video posts nothing'
