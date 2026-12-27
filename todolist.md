1、 验证码的表需要换成redis
2、 数据库migration

服务器-mysql
CREATE DATABASE jersy CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'jersy_user'@'localhost' IDENTIFIED BY '123456...';
GRANT ALL PRIVILEGES ON jersy.* TO 'jersy_user'@'localhost';
FLUSH PRIVILEGES;
EXIT;


    location /aijersey/ {
        alias /var/www/aijersey/dist/;
        index index.html;
        try_files $uri $uri/ /aijersey/index.html;
    }

服务器
http://45.249.244.20/
用户：ubuntu
密码：root3215.
mysql: jersy_user/123456...

常用
pm2 logs jersy_backend
pm2 start jersy_backend
pm2 restart jersy_backend
journalctl -u mihomo -f 查看mihomo日志
sudo systemctl start mihomo
sudo chown -R ubuntu:ubuntu /home/ubuntu/mihomo 给文件授权

systemctl reload nginx


# vpn
- 到ikuuu vpn复制链接
- 下载yaml
 wget -O config.yaml "https://fhb56.no-mad-sub.one/link/S2PQWlPUOX1GUyR2?clash=3&ext
end=1"
- 开启mihomo 代理
systemctl restart mihomo
- 检验
 curl -x http://127.0.0.1:7890 -H "x-goog-api-key:AIzaSyBxU1bs6J6WsT82M-00Oxkn_dCsji
X88x8" https://generativelanguage.googleapis.com/v1beta/models