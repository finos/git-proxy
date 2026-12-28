#!/bin/bash
head -c 2097152 /dev/zero | tr '\0' x
exit 0
