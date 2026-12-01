FROM alpine:3.24@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a
RUN apk upgrade --no-cache && apk add --no-cache apache2 php85 php85-apache2 php85-session \
    && sed -i 's/^Listen 80$/Listen 8080/; /^LoadModule autoindex_module/s/^/#/; /^LoadModule status_module/s/^/#/' /etc/apache2/httpd.conf \
    && mkdir -p /run/apache2
COPY apache.conf /etc/apache2/conf.d/zz-lab.conf
# The shared /var/log volume hides Alpine's default Apache log directory.
# Global logs must also use stdio, including failures before VirtualHost setup.
RUN sed -i 's@^ErrorLog .*@ErrorLog /proc/self/fd/2@; s@^[[:space:]]*CustomLog .*@CustomLog /proc/self/fd/1 combined@' /etc/apache2/httpd.conf
COPY mpm_prefork.conf /etc/apache2/conf.d/zz-mpm.conf
COPY lab.ini /etc/php85/conf.d/99-lab.ini
COPY app-log.php /opt/ci-compose/app-log.php
COPY index.php /var/www/html/index.php
COPY ready.json /var/www/health/ready.json
COPY health.json /var/www/health/health.json
ENV IDLE_MS=100 APP_WORKERS=1 MAX_WAIT_MS=4000
EXPOSE 8080
CMD ["httpd", "-D", "FOREGROUND"]
