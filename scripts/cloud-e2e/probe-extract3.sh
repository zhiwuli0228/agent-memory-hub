#!/bin/sh
echo "== latest extractions for memhub sessions =="
docker logs tdai-memory-core --since 40m 2>&1 | grep -iE 'memhub-(private|team)' | grep -iE 'l1|extract|scene|checkpoint' | tail -25
echo "== recent l1-extractor lines =="
docker logs tdai-memory-core --since 40m 2>&1 | grep -iE 'l1-extractor' | tail -15
