#!/bin/bash
code=$(curl -o /dev/null -sL -m 12 -A "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" -w "%{http_code}" "$1" 2>/dev/null)
echo "$code $1"
