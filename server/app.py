import eventlet
eventlet.monkey_patch()
import os
import time

from flask import Flask, request, jsonify, send_from_directory
from flask_cors import CORS
from flask_jwt_extended import JWTManager, create_access_token, jwt_required, get_jwt_identity, decode_token
from flask_socketio import SocketIO, emit, join_room, leave_room
from werkzeug.security import generate_password_hash, check_password_hash
from models import db, User, Message, Friendship

app = Flask(__name__, static_folder='../client/dist', static_url_path='/')
app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY', 'super-secret-key-change-this-in-production')
app.config['SQLALCHEMY_DATABASE_URI'] = os.environ.get('DATABASE_URL', 'sqlite:///e2ee_chat.db')
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
app.config['JWT_SECRET_KEY'] = os.environ.get('JWT_SECRET_KEY', 'jwt-secret-key-change-this-in-production')

CORS(app, resources={r"/*": {"origins": "*"}})

db.init_app(app)
jwt = JWTManager(app)

# 🔧 修正：Socket.IO 預設單一封包上限只有 1 MB，超過就會直接把連線切掉。
#    檔案會先轉成 base64、加密後再轉一次 base64，體積約變成 1.8 倍，
#    2 MB 的檔案送出時約 3.6 MB，所以上限調到 10 MB。
socketio = SocketIO(
    app,
    cors_allowed_origins="*",
    async_mode='eventlet',
    logger=True,
    engineio_logger=True,
    max_http_buffer_size=10 * 1024 * 1024
)

with app.app_context():
    db.create_all()

    # 🆕 舊的資料庫沒有 duration 欄位時自動補上（create_all 不會幫既有資料表加欄位）
    from sqlalchemy import inspect, text
    _cols = [c['name'] for c in inspect(db.engine).get_columns('messages')]
    if 'duration' not in _cols:
        db.session.execute(text("ALTER TABLE messages ADD COLUMN duration INTEGER NOT NULL DEFAULT 0"))
        db.session.commit()
        print("已為 messages 資料表新增 duration 欄位")

# --- REST API: AUTHENTICATION & KEY MANAGEMENT ---

@app.route('/api/register', methods=['POST'])
def register():
    data = request.get_json()
    if not data:
        return jsonify({'error': 'Missing request body'}), 400
        
    username = data.get('username')
    password = data.get('password') or data.get('password_hash')
    rsa_public_key = data.get('rsa_public_key')
    encrypted_rsa_private_key = data.get('encrypted_rsa_private_key')
    
    if not all([username, password, rsa_public_key, encrypted_rsa_private_key]):
        return jsonify({'error': 'Missing required fields'}), 400
        
    if User.query.filter_by(username=username).first():
        return jsonify({'error': 'Username already exists'}), 400
        
    hashed_password = generate_password_hash(password)
    user = User(
        username=username,
        password_hash=hashed_password,
        rsa_public_key=rsa_public_key,
        encrypted_rsa_private_key=encrypted_rsa_private_key
    )
    
    db.session.add(user)
    db.session.commit()
    
    return jsonify({'message': 'User registered successfully'}), 201

@app.route('/api/login', methods=['POST'])
def login():
    data = request.get_json()
    if not data:
        return jsonify({'error': 'Missing request body'}), 400
        
    username = data.get('username')
    password = data.get('password')
    
    if not username or not password:
        return jsonify({'error': 'Missing username or password'}), 400
        
    user = User.query.filter_by(username=username).first()
    if not user or not check_password_hash(user.password_hash, password):
        return jsonify({'error': 'Invalid username or password'}), 401
        
    access_token = create_access_token(identity=str(user.id))
    return jsonify({
        'access_token': access_token,
        'user': {
            'id': user.id,
            'username': user.username,
            'rsa_public_key': user.rsa_public_key
        },
        'encrypted_rsa_private_key': user.encrypted_rsa_private_key
    }), 200

@app.route('/api/users', methods=['GET'])
@jwt_required()
def get_users():
    current_user_id = int(get_jwt_identity())
    users = User.query.filter(User.id != current_user_id).all()
    return jsonify([u.to_dict() for u in users]), 200

@app.route('/api/friends', methods=['GET'])
@jwt_required()
def get_friends():
    current_user_id = int(get_jwt_identity())
    friendships = Friendship.query.filter_by(user_id=current_user_id).all()
    friend_ids = [f.friend_id for f in friendships]
    
    friends = User.query.filter(User.id.in_(friend_ids)).all() if friend_ids else []
    return jsonify([u.to_dict() for u in friends]), 200

@app.route('/api/friends/add', methods=['POST'])
@jwt_required()
def add_friend():
    current_user_id = int(get_jwt_identity())
    data = request.get_json()
    if not data or not data.get('username'):
        return jsonify({'error': '請輸入使用者名稱'}), 400
        
    target_username = data.get('username').strip()
    target_user = User.query.filter_by(username=target_username).first()
    
    if not target_user:
        return jsonify({'error': '找不到該使用者'}), 404
        
    if target_user.id == current_user_id:
        return jsonify({'error': '不能將自己加為好友'}), 400
        
    existing_friendship = Friendship.query.filter_by(user_id=current_user_id, friend_id=target_user.id).first()
    if existing_friendship:
        return jsonify({'error': '該使用者已經在您的好友列表中'}), 400

    try:
        friendship = Friendship(user_id=current_user_id, friend_id=target_user.id, timestamp=int(time.time()))
        db.session.add(friendship)
        db.session.commit()
        return jsonify({'message': '加好友成功', 'friend': target_user.to_dict()}), 200
    except Exception as e:
        db.session.rollback()
        return jsonify({'error': '加好友失敗'}), 500

@app.route('/api/users/<username>/public-key', methods=['GET'])
@jwt_required()
def get_user_public_key(username):
    user = User.query.filter_by(username=username).first()
    if not user:
        return jsonify({'error': 'User not found'}), 404
    return jsonify({'rsa_public_key': user.rsa_public_key}), 200

@app.route('/api/messages/<int:other_user_id>', methods=['GET'])
@jwt_required()
def get_messages(other_user_id):
    current_user_id = int(get_jwt_identity())
    messages = Message.query.filter(
        ((Message.sender_id == current_user_id) & (Message.receiver_id == other_user_id)) |
        ((Message.sender_id == other_user_id) & (Message.receiver_id == current_user_id))
    ).order_by(Message.timestamp.asc()).all()
    
    return jsonify([m.to_dict() for m in messages]), 200

# 🆕 刪除訊息（訊息銷毀時，前端會呼叫這支）。只有寄件者或收件者可以刪
@app.route('/api/messages/<int:message_id>', methods=['DELETE'])
@jwt_required()
def delete_message(message_id):
    current_user_id = int(get_jwt_identity())
    msg = db.session.get(Message, message_id)
    if not msg or current_user_id not in (msg.sender_id, msg.receiver_id):
        return jsonify({'error': 'Message not found'}), 404
    db.session.delete(msg)
    db.session.commit()
    return jsonify({'ok': True}), 200

# --- Socket.IO: 連線與權限驗證 ---

@socketio.on('connect')
def handle_connect(auth):
    token = auth.get('token') if auth else None
    if not token:
        token = request.args.get('token')
        
    if not token:
        print("Socket 連線失敗: 未提供 Auth Token")
        return False  
        
    try:
        decoded = decode_token(token)
        user_id = decoded['sub']
        
        from flask import session
        session['socket_user_id'] = user_id
        
        join_room(f"user_{user_id}")
        print(f"User {user_id} 成功建立 Socket 連線並加入個人房間 user_{user_id}")
    except Exception as e:
        print(f"Socket Token 驗證失敗: {e}")
        return False

@socketio.on('join')
def handle_join(data):
    room = data.get('room')
    if room:
        join_room(room)
        print(f"Socket Client 加入房間: {room}")

@socketio.on('send_message')
def handle_send_message(data):
    from flask import session
    sender_id = session.get('socket_user_id')
    if not sender_id:
        emit('error', {'message': '尚未通過驗證'})
        return

    recipient_id = data.get('recipient_id') or data.get('receiver_id')
    message_type = data.get('message_type', 'text')
    file_name = data.get('file_name')
    
    ciphertext = data.get('ciphertext')
    aes_iv = data.get('aes_iv')
    encrypted_key_sender = data.get('encrypted_key_sender')
    encrypted_key_receiver = data.get('encrypted_key_receiver')
    
    if not all([recipient_id, ciphertext, aes_iv, encrypted_key_sender, encrypted_key_receiver]):
        emit('error', {'message': '缺少必要參數或加密欄位'})
        return

    # 🆕 銷毀時間（秒）：0 = 永不銷毀；格式不合法或超過 7 天就用 60 秒
    try:
        duration = int(data.get('duration', 60))
    except (TypeError, ValueError):
        duration = 60
    if duration < 0 or duration > 7 * 86400:
        duration = 60
        
    try:
        msg = Message(
            sender_id=int(sender_id),
            receiver_id=int(recipient_id),
            message_type=message_type,
            ciphertext=ciphertext,
            file_name=file_name,
            aes_iv=aes_iv,
            encrypted_key_sender=encrypted_key_sender,
            encrypted_key_receiver=encrypted_key_receiver,
            timestamp=int(time.time()),
            duration=duration
        )
        db.session.add(msg)
        db.session.commit()
        payload = msg.to_dict()
    except Exception as e:
        db.session.rollback()
        print(f"發送訊息發生錯誤: {e}")
        emit('error', {'message': '資料庫儲存失敗'})
        return

    # 🔧 修正：廣播移到 try 外面。原本如果廣播時出錯，會被當成「資料庫儲存失敗」，
    #    但訊息其實已經存進去了，寄件者會看到「傳送失敗」。
    socketio.emit('receive_message', payload, room=f"user_{recipient_id}")

    # 🆕 回給寄件者的那份帶上 clientTempId，前端才能精準對應到「傳送中」的那則訊息
    sender_payload = dict(payload)
    client_temp_id = data.get('clientTempId')
    if client_temp_id:
        sender_payload['clientTempId'] = client_temp_id
    socketio.emit('receive_message', sender_payload, room=f"user_{sender_id}")

@socketio.on('mark_read')
def handle_mark_read(data):
    from flask import session
    user_id = session.get('socket_user_id')
    sender_id = data.get('sender_id')
    
    if not user_id or not sender_id:
        return
        
    try:
        unread_msgs = Message.query.filter_by(
            sender_id=int(sender_id),
            receiver_id=int(user_id),
            is_read=False
        ).all()
        
        if unread_msgs:
            read_ids = [m.id for m in unread_msgs]   # 🆕 commit 之前先取 id
            for msg in unread_msgs:
                msg.is_read = True
            db.session.commit()
            
            # 🆕 一併告訴寄件者「哪幾則」被讀了，前端才不會把之後才送出的訊息也標成已讀
            socketio.emit(
                'messages_read',
                {'reader_id': int(user_id), 'message_ids': read_ids},
                room=f"user_{sender_id}"
            )
    except Exception as e:
        db.session.rollback()
        print(f"標記已讀失敗: {e}")

# --- 前端靜態檔案託管（SPA Fallback） ---

@app.route('/', defaults={'path': ''})
@app.route('/<path:path>')
def serve_frontend(path):
    if path != "" and app.static_folder and os.path.exists(os.path.join(app.static_folder, path)):
        return send_from_directory(app.static_folder, path)
    if app.static_folder and os.path.exists(os.path.join(app.static_folder, 'index.html')):
        return send_from_directory(app.static_folder, 'index.html')
    return jsonify({'error': 'Frontend build not found. Please run `npm run build` in client/'}), 404

if __name__ == '__main__':
    socketio.run(app, host='0.0.0.0', port=5000, debug=True)